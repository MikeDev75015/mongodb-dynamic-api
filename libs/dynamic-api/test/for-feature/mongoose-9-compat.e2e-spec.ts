import { afterEach, describe, expect, it } from 'vitest';
import { Prop, Schema } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import mongoose from 'mongoose';
import { AfterSaveCallback, BaseEntity, DynamicApiModule, DynamicApiSchema } from '../../src';
import { closeTestingApp, createTestingApp, server } from '../e2e.setup';
import 'dotenv/config';

/**
 * E2E — Mongoose 9 behaviours the library has to absorb for its consumers:
 * - aggregation-pipeline updates through the callback methods (Mongoose 9 rejects them unless
 *   `updatePipeline: true` is set, which `updateOneDocument` / `updateManyDocuments` do);
 * - schema `pre` hooks registered through `@DynamicApiSchema({ hooks })` without a `next` argument;
 * - string `_id` filters against `BaseEntity._id` (typed `Types.ObjectId`).
 */

@Schema({ collection: 'mongoose9-orders' })
class OrderEntity extends BaseEntity {
  @Prop({ type: String, required: true })
  reference: string;

  @Prop({ type: Number, default: 0 })
  amount: number;
}

@Schema({ collection: 'mongoose9-stats' })
class StatEntity extends BaseEntity {
  @Prop({ type: String, required: true })
  group: string;

  @Prop({ type: Number, default: 0 })
  total: number;

  @Prop({ type: Number, default: 0 })
  doubled: number;
}

@DynamicApiSchema({
  collection: 'mongoose9-articles',
  hooks: [
    {
      type: 'CreateOne',
      method: 'pre',
      callback: async function (this: ArticleEntity): Promise<void> {
        this.slug = this.title.toLowerCase().replace(/\s+/g, '-');
      },
    },
  ],
})
class ArticleEntity extends BaseEntity {
  @Prop({ type: String, required: true })
  title: string;

  @Prop({ type: String })
  slug: string;
}

@DynamicApiSchema({
  collection: 'mongoose9-locked-articles',
  hooks: [
    {
      type: 'CreateOne',
      method: 'pre',
      callback: async function (): Promise<void> {
        throw new Error('creation locked');
      },
    },
  ],
})
class LockedArticleEntity extends BaseEntity {
  @Prop({ type: String, required: true })
  title: string;
}

type StatResponse = { id: string; group: string; total: number; doubled: number };

async function buildApp(callback?: AfterSaveCallback<OrderEntity>) {
  DynamicApiModule.state['resetState']();

  const moduleRef = await Test.createTestingModule({
    imports: [
      DynamicApiModule.forRoot(process.env.MONGO_DB_URL),
      DynamicApiModule.forFeature({
        entity: OrderEntity,
        controllerOptions: { path: 'orders' },
        routes: [{ type: 'CreateOne', callback }, { type: 'GetMany' }],
      }),
      DynamicApiModule.forFeature({ entity: StatEntity, controllerOptions: { path: 'stats' } }),
      DynamicApiModule.forFeature({ entity: ArticleEntity, controllerOptions: { path: 'articles' } }),
      DynamicApiModule.forFeature({
        entity: LockedArticleEntity,
        controllerOptions: { path: 'locked-articles' },
      }),
    ],
  }).compile();

  await createTestingApp(moduleRef);
}

describe('Mongoose 9 compatibility (e2e)', () => {
  afterEach(async () => {
    await closeTestingApp(mongoose.connections);
  });

  describe('aggregation-pipeline updates in callback methods', () => {
    it('updateOneDocument should apply a pipeline update on the document matched by a string _id', async () => {
      const callback: AfterSaveCallback<OrderEntity> = async (order, methods) => {
        const stat = await methods.createOneDocument(StatEntity, { group: order.reference, total: order.amount });
        await methods.updateOneDocument(
          StatEntity,
          { _id: stat.id },
          [{ $set: { doubled: { $multiply: ['$total', 2] } } }],
        );
      };
      await buildApp(callback);

      const { status } = await server.post('/orders', { reference: 'one', amount: 21 });
      expect(status).toBe(201);

      const { body } = await server.get('/stats');
      const stat = (body as StatResponse[]).find((s) => s.group === 'one');
      expect(stat).toMatchObject({ total: 21, doubled: 42 });
    });

    it('updateManyDocuments should apply a pipeline update on every matched document', async () => {
      const callback: AfterSaveCallback<OrderEntity> = async (order, methods) => {
        await methods.createManyDocuments(StatEntity, [
          { group: order.reference, total: 1 },
          { group: order.reference, total: 5 },
          { group: 'other', total: 9 },
        ]);
        await methods.updateManyDocuments(
          StatEntity,
          { group: order.reference },
          [{ $set: { doubled: { $multiply: ['$total', 2] } } }],
        );
      };
      await buildApp(callback);

      const { status } = await server.post('/orders', { reference: 'many', amount: 0 });
      expect(status).toBe(201);

      const { body } = await server.get('/stats');
      const stats = (body as StatResponse[]).map(({ group, total, doubled }) => ({ group, total, doubled }));
      expect(stats).toHaveLength(3);
      expect(stats).toEqual(expect.arrayContaining([
        { group: 'many', total: 1, doubled: 2 },
        { group: 'many', total: 5, doubled: 10 },
        { group: 'other', total: 9, doubled: 0 },
      ]));
    });

    it('updateOneDocument should still apply a classic operator update', async () => {
      const callback: AfterSaveCallback<OrderEntity> = async (order, methods) => {
        const stat = await methods.createOneDocument(StatEntity, { group: order.reference, total: 1 });
        await methods.updateOneDocument(StatEntity, { _id: stat.id }, { $inc: { total: 4 } });
      };
      await buildApp(callback);

      await server.post('/orders', { reference: 'classic', amount: 0 });

      const { body } = await server.get('/stats');
      expect((body as StatResponse[]).find((s) => s.group === 'classic')).toMatchObject({ total: 5 });
    });
  });

  describe('schema pre hooks without next()', () => {
    it('should run an async pre hook before the document is saved', async () => {
      await buildApp();

      const { body, status } = await server.post('/articles', { title: 'Hello Mongoose Nine' });

      expect(status).toBe(201);
      expect(body).toMatchObject({ title: 'Hello Mongoose Nine', slug: 'hello-mongoose-nine' });
    });

    it('should abort the operation when the pre hook rejects', async () => {
      await buildApp();

      const { status } = await server.post('/locked-articles', { title: 'never saved' });
      expect(status).toBeGreaterThanOrEqual(400);

      const { body } = await server.get('/locked-articles');
      expect(body).toEqual([]);
    });
  });
});
