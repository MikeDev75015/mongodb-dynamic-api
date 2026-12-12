[Back to README](https://github.com/MikeDev75015/mongodb-dynamic-api/blob/main/README.md)

---

# Migrating to v7

v7 moves the library from Mongoose 8 to **Mongoose 9** (MongoDB Node.js driver 7.x). Mongoose 8 pins
the 6.x driver, which cannot receive the driver 7.8.0 security fix for `mongodb+srv://` connection
strings — upgrading Mongoose is the only way to ship it. No `mongodb-dynamic-api` symbol is renamed;
every change below comes from Mongoose 9 itself. Walk through the checklist; each item states who is
affected, what fails, and the fix.

## 📋 Table of Contents

- [Checklist](#checklist)
- [1. Requirements](#1-requirements)
- [2. `FilterQuery` is now `QueryFilter`](#2-filterquery-is-now-queryfilter)
- [3. `BaseEntity._id` is typed `Types.ObjectId`](#3-baseentity_id-is-typed-typesobjectid)
- [4. Schema `pre` hooks no longer receive `next`](#4-schema-pre-hooks-no-longer-receive-next)
- [5. Aggregation-pipeline updates need `updatePipeline: true`](#5-aggregation-pipeline-updates-need-updatepipeline-true)
- [6. `new: true` is deprecated](#6-new-true-is-deprecated)
- [Other Mongoose 9 changes](#other-mongoose-9-changes)

---

## Checklist

| # | Change | Affects you if… | Symptom |
|---|---|---|---|
| 1 | Mongoose 9, Node.js >= 20.19 | you pin `mongoose@8` or run an older Node.js | duplicate Mongoose copies, `Schema hasn't been registered`, install warnings |
| 2 | `FilterQuery` → `QueryFilter` | you import `FilterQuery` from `mongoose` | `TS2614: Module '"mongoose"' has no exported member 'FilterQuery'` |
| 3 | `BaseEntity._id: Types.ObjectId` | you cast `_id`, or type reference fields with the schema `ObjectId` | `TS2322: Type 'string' is not assignable to type 'StrictCondition<…>'` |
| 4 | `pre` hooks without `next` | a `hooks` callback calls `next()` | `TypeError: next is not a function` |
| 5 | update pipelines are opt-in | you pass an array of stages to a Mongoose model update | `Cannot pass an array to query updates unless the updatePipeline option is set` |
| 6 | `new: true` deprecated | you call `findOneAndUpdate` / `findOneAndReplace` on a model | `[MONGOOSE] Warning: … the new option … is deprecated` |

---

## 1. Requirements

- **Node.js >= 20.19.0** (Mongoose 9 requirement).
- **`mongoose@^9`** everywhere in your app: if your `package.json` lists `mongoose` itself, bump it to
  `^9.13.4` so npm keeps a single copy shared with `mongodb-dynamic-api` and `@nestjs/mongoose`.

```bash
npm install mongodb-dynamic-api@^7 mongoose@^9
```

```bash
npm ls mongoose mongodb
```

`npm ls` must print one `mongoose@9.x` and one `mongodb@7.9.x` (or later).

---

## 2. `FilterQuery` is now `QueryFilter`

Mongoose 9 renamed the type. Every `mongodb-dynamic-api` signature that used `FilterQuery<Entity>`
now uses `QueryFilter<Entity>`: the callback methods (`findManyDocuments`, `findOneDocument`,
`updateManyDocuments`, `updateOneDocument`, `rawUpdateManyDocuments`, `rawUpdateOneDocument`,
`deleteManyDocuments`, `deleteOneDocument`), `QueryScope`, and the `filter` option of
`@EntityExists` / `@IsUnique`.

```typescript
// Before (v6)
import { FilterQuery } from 'mongoose';
import { User } from './user.entity';

const activeUsers: FilterQuery<User> = { isActive: true };
```

```typescript
// After (v7)
import { QueryFilter } from 'mongoose';
import { User } from './user.entity';

const activeUsers: QueryFilter<User> = { isActive: true };
```

`QueryFilter` is also stricter: a top-level key must match the type of the entity property (it no
longer resolves to `any`). A filter built from dynamic keys needs an explicit cast:

```typescript
import { QueryFilter } from 'mongoose';
import { User } from './user.entity';

function byField(field: keyof User, value: string): QueryFilter<User> {
  return { [field]: value } as QueryFilter<User>;
}
```

---

## 3. `BaseEntity._id` is typed `Types.ObjectId`

`BaseEntity._id` was typed with the Mongoose *schema* class (`mongoose.ObjectId`). Mongoose 9 filters
only accept a string for properties typed with the *runtime* class, so `_id` is now `Types.ObjectId` —
which is what the value always was at runtime. `{ _id: '507f1f77bcf86cd799439011' }` keeps compiling
in every callback method, and `_id.toString()` no longer needs a cast.

```typescript
import { AfterSaveCallback } from 'mongodb-dynamic-api';
import { Order } from './order.entity';
import { User } from './user.entity';

export const linkOrderToUser: AfterSaveCallback<Order> = async (order, methods) => {
  const user = await methods.findOneDocument(User, { _id: order.userId });

  if (user) {
    const userId: string = user._id.toString(); // v6 needed a cast here
    await methods.updateOneDocument(User, { _id: userId }, { $set: { lastOrderId: order.id } });
  }
};
```

Apply the same fix to **your own reference fields**: declare the property with `Types.ObjectId`
(the `@Prop` type is unchanged).

```typescript
import { Prop } from '@nestjs/mongoose';
import { Schema as MongooseSchema, Types } from 'mongoose';
import { BaseEntity, DynamicApiSchema } from 'mongodb-dynamic-api';

@DynamicApiSchema({ collection: 'posts' })
export class Post extends BaseEntity {
  @Prop({ type: String, required: true })
  title: string;

  // Before (v6): `author: MongooseSchema.Types.ObjectId;`
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Author' })
  author: Types.ObjectId;
}
```

---

## 4. Schema `pre` hooks no longer receive `next`

Mongoose 9 calls `pre` middleware without a `next` argument. A `hooks` callback (or a hook registered
in `customInit`) that still calls `next()` throws. Return a promise — or nothing — instead; throw to
abort the operation.

```typescript
import { Prop } from '@nestjs/mongoose';
import { BaseEntity, DynamicApiSchema } from 'mongodb-dynamic-api';

@DynamicApiSchema({
  collection: 'articles',
  hooks: [
    {
      type: 'CreateOne',
      method: 'pre',
      // Before (v6): `callback: function (this: Article, next: () => void) { …; next(); }`
      callback: async function (this: Article): Promise<void> {
        this.slug = this.title.toLowerCase().replace(/\s+/g, '-');
      },
    },
  ],
})
export class Article extends BaseEntity {
  @Prop({ type: String, required: true })
  title: string;

  @Prop({ type: String })
  slug: string;
}
```

---

## 5. Aggregation-pipeline updates need `updatePipeline: true`

Mongoose 9 rejects an array of stages passed as an update unless `updatePipeline: true` is set.

- **Callback methods** — `updateOneDocument`, `updateManyDocuments` and the reset-password
  `updateUserByEmail` accept `UpdateWithAggregationPipeline` and set the option for you: nothing to
  change.
- **Your own model calls** (custom routes, `DynamicApiEntityService.getModel`) — add the option:

```typescript
import { DynamicApiEntityService } from 'mongodb-dynamic-api';
import { Product } from './product.entity';

export async function applyDiscount(productId: string, rate: number): Promise<void> {
  const model = await DynamicApiEntityService.getModel(Product);

  await model.updateOne(
    { _id: productId },
    [{ $set: { price: { $multiply: ['$price', 1 - rate] } } }],
    { updatePipeline: true },
  ).exec();
}
```

---

## 6. `new: true` is deprecated

`findOneAndUpdate()` / `findOneAndReplace()` print a deprecation warning for `new` and
`returnOriginal`. The library itself now uses `returnDocument`; do the same in custom routes.

```typescript
import { DynamicApiEntityService } from 'mongodb-dynamic-api';
import { Product } from './product.entity';

export async function renameProduct(productId: string, name: string): Promise<Product | null> {
  const model = await DynamicApiEntityService.getModel(Product);

  return model
    .findByIdAndUpdate(productId, { $set: { name } }, { returnDocument: 'after' }) // was `{ new: true }`
    .lean<Product>()
    .exec();
}
```

---

## Other Mongoose 9 changes

Not used by the library, but they apply to code you run on the same Mongoose instance:
`isValidObjectId()` returns `false` for numbers, the `background` index option is removed, UUID
fields are returned as MongoDB `UUID` objects, and `Model.create()` no longer takes a generic
parameter. Full list: [Mongoose 9 migration guide](https://mongoosejs.com/docs/migrating_to_9.html).
