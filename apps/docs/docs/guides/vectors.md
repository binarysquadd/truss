---
title: Vectors
description: "Store embeddings and run similarity search in Postgres with pgvector and Truss, and see which installs include it."
---

!!! note "Signing in to `/api`"

    Samples that call `/api` leave out the session cookie and the `X-CSRF-Token` header that writes need.
    See [Call the dashboard API from a script](../api-reference/rest-api.md#call-the-dashboard-api-from-a-script).

!!! note "Which installs have pgvector"

    New Docker Compose installs include it, and so do databases created by the Truss operator. The Helm
    chart does not: connect a Postgres that has it. For a Compose install from 0.5.0 or older, see
    [Adding pgvector](../getting-started/upgrading.md#adding-pgvector-to-an-older-install).

Truss includes built-in support for pgvector: the PostgreSQL extension for vector similarity search. Store embeddings, create indexes, and run similarity queries from the dashboard or API.

!!! note "Admin session required"

    Enabling pgvector (`POST /api/vectors/enable`) and creating or deleting collections and
    indexes require an admin dashboard session (a `truss_session` cookie for an admin identity).
    Checking status, listing/browsing collections, and running similarity search do not.

## Setup

pgvector must be installed in your PostgreSQL instance. Most managed Postgres providers include it. For self-hosted Postgres:

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

Or via the Truss dashboard, navigate to **Database > Vectors** and click "Enable pgvector".

### Check status

```bash
curl http://localhost:3000/api/vectors/status
```

Returns whether the `vector` extension is installed and available.

## Collections

A "collection" in Truss is a regular Postgres table with a `vector` column. The dashboard provides a GUI for creating and managing these tables.

### Create a collection

```bash
curl -X POST http://localhost:3000/api/vectors/collections \
  -H "Content-Type: application/json" \
  -d '{
    "schema": "public",
    "name": "documents",
    "dimensions": 1536
  }'
```

This creates a table with `id`, `content`, `embedding` (vector), and `metadata` (jsonb) columns.

### List collections

```bash
curl http://localhost:3000/api/vectors/collections
```

### Get collection details

```bash
curl http://localhost:3000/api/vectors/collections/public/documents
```

Returns column info, row count, indexes, and dimension size.

### Delete a collection

```bash
curl -X DELETE http://localhost:3000/api/vectors/collections/public/documents
```

## Storing vectors

Use the Auto-REST API or SQL-over-HTTP to insert embeddings:

```bash
# Via Auto-REST
curl -X POST http://localhost:3000/v1/db/documents \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "The quick brown fox",
    "embedding": "[0.1, 0.2, 0.3, ...]",
    "metadata": {"source": "wikipedia"}
  }'

# Via SQL
curl -X POST http://localhost:3000/v1/sql \
  -H "apikey: truss_sk_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "INSERT INTO documents (content, embedding, metadata) VALUES ($1, $2::vector, $3)",
    "params": ["The quick brown fox", "[0.1, 0.2, 0.3]", {"source": "wikipedia"}]
  }'
```

Send the embedding as text, in quotes, as above. One request can have up to 256 KB, which is about 13 rows with 1,536 dimensions.

## Similarity search

```bash
curl -X POST http://localhost:3000/api/vectors/collections/public/documents/search \
  -H "Content-Type: application/json" \
  -d '{
    "vector": [0.1, 0.2, 0.3, ...],
    "topK": 10,
    "metric": "cosine"
  }'
```

`topK` can be up to 100. This route is for the console and administrators: it does not apply row-level security. In your app, search with
[`/v1/sql`](../api-reference/rest-api.md#sql-over-http). Values for `metric`:

- `cosine`: cosine distance (default, good for normalized embeddings)
- `l2`: Euclidean distance
- `inner`: inner product

## Indexes

For large collections, create a vector index to speed up similarity search:

### Create an index

```bash
curl -X POST http://localhost:3000/api/vectors/collections/public/documents/indexes \
  -H "Content-Type: application/json" \
  -d '{
    "type": "hnsw",
    "column": "embedding",
    "metric": "cosine"
  }'
```

Use the same `metric` as in your searches, or Postgres does not use the index. For `ivfflat` you can also set `lists`. To set `m` or
`ef_construction`, create the index with SQL.

Index types:

- **HNSW**: best for most use cases, good recall/speed tradeoff
- **IVFFlat**: faster to build, good for very large datasets

**Large tables.** The console stops an index build after 10 seconds, and `/v1/sql` after 30. Build a large index with `psql` inside the
Postgres container. `concurrently` lets your app write in the meantime:

```sql
create index concurrently on documents using hnsw (embedding vector_cosine_ops);
```

**More than 2,000 dimensions.** An index on a `vector` column stops at 2,000. Ask your model for shorter embeddings, or index a
`halfvec`, which goes up to 4,000:

```sql
create index on documents using hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops);
select id, content from documents order by embedding::halfvec(3072) <=> $1::halfvec(3072) limit 10;
```

**Searches with a filter or row-level security.** By default, pgvector finds the nearest rows first and filters them afterwards, so you can get
too few rows or none. Tell it to keep looking:

```sql
alter database postgres set hnsw.iterative_scan = 'strict_order';
```

Use the name of your own database. It applies to new connections, so restart the API afterwards.

### List indexes

Indexes are included in the collection details response.

### Delete an index

```bash
curl -X DELETE http://localhost:3000/api/vectors/collections/public/documents/indexes/{index_name}
```

## Browse items

```bash
curl "http://localhost:3000/api/vectors/collections/public/documents/items?limit=50&offset=0"
```

## Dashboard

The **Database > Vectors** view in the dashboard provides:

- Extension status and enable/disable
- Collection browser with row counts
- Similarity search playground (paste a vector, see results)
- Index management (create HNSW/IVFFlat, monitor size)

## SDK / Code Examples

=== "JavaScript"

    ```javascript
    import pg from "pg";

    const pool = new pg.Pool({ connectionString: DATABASE_URL });

    // 1. Insert a vector embedding
    await pool.query(`
      INSERT INTO embeddings (content, embedding)
      VALUES ($1, $2::vector)
    `, ["Hello world", "[0.1, 0.2, 0.3, ...]"]);

    // 2. Similarity search (cosine distance)
    const { rows } = await pool.query(`
      SELECT id, content, embedding <=> $1::vector AS distance
      FROM embeddings
      ORDER BY embedding <=> $1::vector
      LIMIT 10
    `, ["[0.1, 0.2, 0.3, ...]"]);
    console.log(rows);

    // 3. Create an HNSW index for fast approximate search
    await pool.query(`
      CREATE INDEX ON embeddings
      USING hnsw (embedding vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
    `);
    ```

=== "Python"

    ```python
    import psycopg2

    conn = psycopg2.connect(DATABASE_URL)
    cur = conn.cursor()

    # 1. Insert a vector embedding
    cur.execute("""
        INSERT INTO embeddings (content, embedding)
        VALUES (%s, %s::vector)
    """, ("Hello world", "[0.1, 0.2, 0.3, ...]"))
    conn.commit()

    # 2. Similarity search (cosine distance)
    cur.execute("""
        SELECT id, content, embedding <=> %s::vector AS distance
        FROM embeddings
        ORDER BY embedding <=> %s::vector
        LIMIT 10
    """, ("[0.1, 0.2, 0.3, ...]", "[0.1, 0.2, 0.3, ...]"))
    results = cur.fetchall()
    print(results)

    # 3. Create an HNSW index
    cur.execute("""
        CREATE INDEX ON embeddings
        USING hnsw (embedding vector_cosine_ops)
        WITH (m = 16, ef_construction = 64)
    """)
    conn.commit()
    ```

=== "cURL"

    ```bash
    # Insert a vector embedding via Truss SQL API
    curl -X POST \
      ${TRUSS_API_URL}/v1/sql \
      -H "apikey: ${SERVICE_ROLE_KEY}" \
      -H "Content-Type: application/json" \
      -d '{
        "sql": "INSERT INTO embeddings (content, embedding) VALUES ($1, $2::vector)",
        "params": ["Hello world", "[0.1, 0.2, 0.3, ...]"]
      }'

    # Similarity search
    curl -X POST \
      ${TRUSS_API_URL}/v1/sql \
      -H "apikey: ${SERVICE_ROLE_KEY}" \
      -H "Content-Type: application/json" \
      -d '{
        "sql": "SELECT id, content, embedding <=> $1::vector AS distance FROM embeddings ORDER BY embedding <=> $1::vector LIMIT 10",
        "params": ["[0.1, 0.2, 0.3, ...]"]
      }'

    # Create HNSW index
    curl -X POST \
      ${TRUSS_API_URL}/v1/sql \
      -H "apikey: ${SERVICE_ROLE_KEY}" \
      -H "Content-Type: application/json" \
      -d '{
        "sql": "CREATE INDEX ON embeddings USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)"
      }'
    ```
