import assert from 'node:assert/strict';
import { BatchFlight } from 'flight-shield';

// Two tenants can have different users with the same local IDs.
const users = [
  { tenant: 'north', id: 1, name: 'Ada' },
  { tenant: 'north', id: 2, name: 'Bo' },
  { tenant: 'south', id: 1, name: 'Kai' },
  { tenant: 'south', id: 2, name: 'Lin' },
];

class MissingUser extends Error {}

// Create this context once per HTTP request, using the authenticated tenant.
function createContext(tenant) {
  const queries = [];
  const userBatch = new BatchFlight(async (ids) => {
    queries.push(ids);
    // Simulate SELECT * FROM users WHERE tenant = $1 AND id = ANY($2).
    const rows = users.filter(user => user.tenant === tenant && ids.includes(user.id));
    const results = new Map(rows.map(user => [user.id, user]));
    for (const id of ids) {
      if (!results.has(id)) results.set(id, new MissingUser(`Missing user ${id}`));
    }
    return results;
  }, {
    maxWindowMs: 5,
    coalesceInFlight: true, // Also share a lookup if a duplicate arrives during the query.
  });
  return { userBatch, queries };
}

// GraphQL field resolvers for organizations { owner { name } posts { author { name } } }.
function owner(org, _args, ctx) {
  return ctx.userBatch.load(org.ownerId);
}

async function author(post, _args, ctx) {
  try {
    return await ctx.userBatch.load(post.authorId);
  } catch (error) {
    if (error instanceof MissingUser) return null; // Only this author is nullable.
    throw error;
  }
}

// A tRPC procedure can fan out the same reads. Queue all fields before awaiting.
function organizationFeed({ ctx, input }) {
  return Promise.all(input.map(async org => {
    const [ownerUser, ...authors] = await Promise.all([
      owner(org, {}, ctx),
      ...org.posts.map(post => author(post, {}, ctx)),
    ]);
    return { owner: ownerUser, authors };
  }));
}

// Five organizations × (one owner + four post authors) = 25 field reads.
const organizations = Array.from({ length: 5 }, (_, i) => ({
  ownerId: 1,
  posts: [2, i === 0 ? 99 : 1, 1, 2].map(authorId => ({ authorId })),
}));

async function request(tenant, ownerName, authorName) {
  const ctx = createContext(tenant);
  const feed = await organizationFeed({ ctx, input: organizations });
  assert.equal(ctx.queries.length, 1);
  assert.deepEqual(ctx.queries[0].toSorted((a, b) => a - b), [1, 2, 99]);
  assert.equal(feed.length, 5);
  for (const [i, org] of feed.entries()) {
    assert.equal(org.owner.name, ownerName);
    assert.deepEqual(org.authors.map(user => user === null ? null : user.name), [
      authorName, i === 0 ? null : ownerName, ownerName, authorName,
    ]);
  }
  console.log(`${tenant}: 25 field reads, 1 query, owner ${feed[0].owner.name}, 1 missing author`);
}

await Promise.all([request('north', 'Ada', 'Bo'), request('south', 'Kai', 'Lin')]);
