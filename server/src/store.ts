import { Firestore, Transaction, type QueryDocumentSnapshot } from '@google-cloud/firestore';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Application, GmailConfig, Review, Store } from './domain.js';
import type { Resume } from './resume-domain.js';
import type { ReferralProfile } from './referrals.js';

type Context = {
  apps: Map<string, Application>;
  reviews: Map<string, Review>;
  writes: (() => void)[];
  transaction: Transaction;
  resumes?: Map<string, Resume>;
};

function applicationFromDocument(doc: QueryDocumentSnapshot): Application {
  const app = doc.data() as Application;
  return { ...app, id: doc.id, roleType: app.roleType ?? 'full-time' };
}

export class FirestoreStore implements Store {
  private context = new AsyncLocalStorage<Context>();
  constructor(private db = new Firestore()) {}
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.context.getStore()) return work();
    return this.db.runTransaction(async (transaction) => {
      const apps = await transaction.get(this.db.collection('applications'));
      const reviews = await transaction.get(this.db.collection('reviewItems'));
      const ctx: Context = {
        apps: new Map(apps.docs.map((doc) => [doc.id, applicationFromDocument(doc)])),
        reviews: new Map(reviews.docs.map((d) => [d.id, { ...d.data(), id: d.id } as Review])),
        writes: [],
        transaction,
      };
      const result = await this.context.run(ctx, work);
      for (const write of ctx.writes) write();
      return result;
    });
  }
  async listApplications() {
    const ctx = this.context.getStore();
    if (ctx) return [...ctx.apps.values()];
    return (await this.db.collection('applications').get()).docs.map(applicationFromDocument);
  }
  async findReferralApplications(threadId: string) {
    const matches = await this.db
      .collection('applications')
      .where('referralThreadIds', 'array-contains', threadId)
      .get();
    return matches.docs.map(applicationFromDocument);
  }
  async listResumes() {
    const ctx = this.context.getStore();
    if (ctx) {
      if (!ctx.resumes) {
        const snapshot = await ctx.transaction.get(this.db.collection('resumes'));
        ctx.resumes = new Map(
          snapshot.docs.map((doc) => [doc.id, { ...doc.data(), id: doc.id } as Resume]),
        );
      }
      return [...ctx.resumes.values()];
    }
    return (await this.db.collection('resumes').get()).docs.map(
      (doc) => ({ ...doc.data(), id: doc.id }) as Resume,
    );
  }
  async saveResume(resume: Resume) {
    const ref = this.db.collection('resumes').doc(resume.id);
    const ctx = this.context.getStore();
    if (ctx) {
      await this.listResumes();
      ctx.resumes!.set(resume.id, resume);
      ctx.writes.push(() => ctx.transaction.set(ref, resume));
    } else await ref.set(resume);
  }
  async deleteResume(id: string) {
    const ref = this.db.collection('resumes').doc(id);
    const ctx = this.context.getStore();
    if (ctx) {
      await this.listResumes();
      ctx.resumes!.delete(id);
      ctx.writes.push(() => ctx.transaction.delete(ref));
    } else await ref.delete();
  }
  async saveApplication(app: Application) {
    const ref = this.db.collection('applications').doc(app.id);
    const ctx = this.context.getStore();
    if (ctx) {
      ctx.apps.set(app.id, app);
      ctx.writes.push(() => ctx.transaction.set(ref, app));
    } else await ref.set(app);
  }
  async deleteApplication(id: string) {
    const ref = this.db.collection('applications').doc(id);
    const ctx = this.context.getStore();
    if (ctx) {
      ctx.apps.delete(id);
      ctx.writes.push(() => ctx.transaction.delete(ref));
    } else await ref.delete();
  }
  async listReview() {
    const ctx = this.context.getStore();
    if (ctx) return [...ctx.reviews.values()];
    return (await this.db.collection('reviewItems').where('resolved', '==', false).get()).docs.map(
      (d) => ({ ...d.data(), id: d.id }) as Review,
    );
  }
  async saveReview(review: Review) {
    const ref = this.db.collection('reviewItems').doc(review.id);
    const ctx = this.context.getStore();
    if (ctx) {
      ctx.reviews.set(review.id, review);
      ctx.writes.push(() => ctx.transaction.set(ref, review));
    } else await ref.set(review);
  }
  async isProcessed(id: string) {
    return (await this.db.collection('processedEmails').doc(id).get()).exists;
  }
  async markProcessed(id: string) {
    await this.db
      .collection('processedEmails')
      .doc(id)
      .set({ processedAt: new Date().toISOString() });
  }
  async getGmail() {
    return (await this.db.doc('config/gmail').get()).data() as GmailConfig | undefined;
  }
  async getIgnoredSenders() {
    const data = (await this.db.doc('config/gmailFilters').get()).data() as
      { addresses: string[] } | undefined;
    return data?.addresses ?? [];
  }
  async saveIgnoredSenders(addresses: string[]) {
    await this.db.doc('config/gmailFilters').set({ addresses });
  }
  async getReferralProfile() {
    return (await this.db.doc('config/referrals').get()).data() as ReferralProfile | undefined;
  }
  async saveReferralProfile(profile: ReferralProfile) {
    await this.db.doc('config/referrals').set(profile);
  }
  async saveGmail(config: GmailConfig) {
    const ref = this.db.doc('config/gmail');
    await this.db.runTransaction(async (transaction) => {
      const previous = (await transaction.get(ref)).data() as GmailConfig | undefined;
      const next = { ...config };
      if (
        previous?.historyId &&
        next.historyId &&
        BigInt(previous.historyId) > BigInt(next.historyId)
      )
        next.historyId = previous.historyId;
      if (previous?.lastSyncAt && next.lastSyncAt && previous.lastSyncAt > next.lastSyncAt)
        next.lastSyncAt = previous.lastSyncAt;
      transaction.set(ref, next, { merge: true });
    });
  }
}
