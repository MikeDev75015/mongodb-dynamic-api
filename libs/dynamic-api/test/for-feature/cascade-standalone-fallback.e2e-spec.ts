import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Prop, Schema } from '@nestjs/mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { Connection } from 'mongoose';
import { BaseEntity, CascadeConfig, DynamicApiModule } from '../../src';
import { closeTestingApp, server } from '../e2e.setup';
import { initApp } from '../shared';
import { getModelFromEntity } from '../utils';
import 'dotenv/config';

@Schema({ collection: 'e2e-standalone-posts' })
class PostEntity extends BaseEntity {
  @Prop({ type: String, required: true })
  title: string;
}

@Schema({ collection: 'e2e-standalone-comments' })
class CommentEntity extends BaseEntity {
  @Prop({ type: String, required: true })
  postId: string;
}

/**
 * Every other e2e file runs on the shared replica set. This one starts its own *standalone*
 * mongod: there a transaction is refused, and the driver reports the refused write as "This
 * MongoDB deployment does not support retryable writes" (retryable writes are on by default).
 * The cascade must recognize it and fall back to sequential deletes instead of reporting
 * `deletedCount: 0` and leaving the parent in place.
 */
describe('DynamicApiModule forFeature - cascade on a standalone MongoDB (e2e)', () => {
  let standalone: MongoMemoryServer;
  let replicaSetUrl: string | undefined;
  let postIds: string[];

  const cascade: CascadeConfig[] = [{ entity: CommentEntity, foreignKey: 'postId', on: 'delete' }];

  const seed = async (_: Connection): Promise<void> => {
    const postModel = await getModelFromEntity(PostEntity);
    const commentModel = await getModelFromEntity(CommentEntity);
    const posts = await postModel.insertMany([{ title: 'first' }, { title: 'second' }]);
    postIds = posts.map((post) => post._id.toString());
    await commentModel.insertMany(postIds.flatMap((postId) => [{ postId }, { postId }]));
  };

  const remaining = async (): Promise<{ posts: number; comments: number }> => {
    const postModel = await getModelFromEntity(PostEntity);
    const commentModel = await getModelFromEntity(CommentEntity);

    return {
      posts: await postModel.countDocuments({ _id: { $in: postIds } }).exec(),
      comments: await commentModel.countDocuments({ postId: { $in: postIds } }).exec(),
    };
  };

  beforeAll(async () => {
    replicaSetUrl = process.env.MONGO_DB_URL;
    standalone = await MongoMemoryServer.create();
    process.env.MONGO_DB_URL = standalone.getUri('dam-standalone-db');
  });

  afterAll(async () => {
    process.env.MONGO_DB_URL = replicaSetUrl;
    await standalone.stop();
  });

  beforeEach(() => {
    DynamicApiModule.state['resetState']();
  });

  afterEach(async () => {
    await closeTestingApp(mongoose.connections);
  });

  it('DeleteOne deletes the parent and its children', async () => {
    await initApp(
      {
        entity: PostEntity,
        controllerOptions: { path: 'standalone-posts' },
        routes: [{ type: 'DeleteOne', cascade }],
        extraImports: [DynamicApiModule.forFeature({ entity: CommentEntity, controllerOptions: { path: 'standalone-comments' } })],
      },
      {},
      seed,
    );

    const { status, body } = await server.delete(`/standalone-posts/${postIds[0]}`);

    expect(status).toBe(200);
    expect(body).toMatchObject({ deletedCount: 1 });
    expect(await remaining()).toEqual({ posts: 1, comments: 2 });
  });

  it('DeleteMany deletes the parents and their children', async () => {
    await initApp(
      {
        entity: PostEntity,
        controllerOptions: { path: 'standalone-posts' },
        routes: [{ type: 'DeleteMany', cascade }],
        extraImports: [DynamicApiModule.forFeature({ entity: CommentEntity, controllerOptions: { path: 'standalone-comments' } })],
      },
      {},
      seed,
    );

    const { status, body } = await server.delete('/standalone-posts', { query: { ids: postIds } });

    expect(status).toBe(200);
    expect(body).toMatchObject({ deletedCount: 2 });
    expect(await remaining()).toEqual({ posts: 0, comments: 0 });
  });
});
