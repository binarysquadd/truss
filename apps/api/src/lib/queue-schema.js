// The SQL side of Queues: our own tables and send functions, next to the engine's tables.
import { createHash } from "node:crypto";

export const ENGINE_SCHEMA = "truss_queue_engine";
export const QUEUE_SCHEMA = "truss_queue";
export const MAX_MESSAGE_BYTES = 128 * 1024;

const E = ENGINE_SCHEMA;
const Q = QUEUE_SCHEMA;

// A dump restored elsewhere, or a branch, has another identity than the one stored inside it.
export const IDENTITY_SQL = `(select s.system_identifier::text || ':' || d.oid::text from pg_control_system() s, pg_database d where d.datname = current_database())`;

export const INSTALL_SQL = `
  create schema if not exists ${Q};
  create table if not exists ${Q}.meta (
    id boolean primary key default true check (id),
    identity text not null,
    held_since timestamptz,
    last_alive_at timestamptz not null default now(),
    restored_from text
  );
  create table if not exists ${Q}.queues (
    name text primary key,
    kind text not null check (kind in ('standard', 'ordered')),
    description text not null default '',
    internal boolean not null default false,
    max_waiting integer not null default 1000000,
    message_ttl_seconds integer not null,
    done_retention_seconds integer not null,
    sending_paused boolean not null default false,
    push jsonb,
    push_failures integer not null default 0,
    push_failing_since timestamptz,
    push_resume_at timestamptz,
    push_disabled_reason text,
    expired_total bigint not null default 0,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );
  create table if not exists ${Q}.attempts (
    id bigint generated always as identity primary key,
    queue text not null references ${Q}.queues (name) on delete cascade,
    message_id uuid not null,
    attempt integer not null,
    outcome text not null,
    error text,
    status_code integer,
    duration_ms integer,
    created_at timestamptz not null default now()
  );
  create index if not exists attempts_message_idx on ${Q}.attempts (queue, message_id, id);
  create index if not exists attempts_created_idx on ${Q}.attempts (created_at);

  create or replace function ${Q}.message_id(queue text, idempotency_key text) returns uuid
  language sql immutable strict set search_path = pg_catalog as $$
    -- 8 and 8 mark it as a valid UUID of version 8, which strict UUID checks accept
    select overlay(overlay(encode(substr(sha256(convert_to(queue || ':' || idempotency_key, 'UTF8')), 1, 16), 'hex') placing '8' from 13) placing '8' from 17)::uuid
  $$;

  create or replace function ${Q}.send_batch(queue text, messages jsonb)
  returns table (item integer, id uuid, duplicate boolean, conflict boolean)
  language plpgsql set search_path = pg_catalog as $$
  declare
    q ${Q}.queues%rowtype;
    e ${E}.queue%rowtype;
    rows jsonb;
    stored uuid[];
  begin
    select * into q from ${Q}.queues t where t.name = queue for key share;
    if not found then raise exception 'queue_not_found: There is no queue called "%".', queue using errcode = 'TQ404'; end if;
    -- The engine checks its foreign key only at commit, so the row is held from here on.
    select * into e from ${E}.queue t where t.name = queue for key share;
    if not found then raise exception 'queue_not_found: There is no queue called "%".', queue using errcode = 'TQ404'; end if;
    if q.sending_paused then raise exception 'sending_paused: Sending to "%" is paused.', queue using errcode = 'TQ409'; end if;
    if e.queued_count >= q.max_waiting then raise exception 'queue_full: "%" already has % messages waiting.', queue, e.queued_count using errcode = 'TQ429'; end if;
    if jsonb_typeof(messages) is distinct from 'array' then raise exception 'invalid_message: messages must be a JSON array.' using errcode = 'TQ400'; end if;

    select jsonb_agg(m.value || jsonb_build_object('n', m.ordinality, 'id',
      case when m.value ? 'idempotency_key' then ${Q}.message_id(queue, m.value->>'idempotency_key') else gen_random_uuid() end) order by m.ordinality)
    into rows from jsonb_array_elements(messages) with ordinality m;

    if exists (select 1 from jsonb_array_elements(rows) m where not (m ? 'body')) then
      raise exception 'invalid_message: every message needs a body.' using errcode = 'TQ400';
    end if;
    if exists (select 1 from jsonb_array_elements(rows) m where octet_length((m->'body')::text) > ${MAX_MESSAGE_BYTES}) then
      raise exception 'message_too_large: a body can have at most ${MAX_MESSAGE_BYTES} bytes.' using errcode = 'TQ413';
    end if;
    if q.kind = 'ordered' and exists (select 1 from jsonb_array_elements(rows) m where coalesce(m->>'ordering_key', '') = '' or m ? 'delay_seconds' or m ? 'priority') then
      raise exception 'invalid_message: an ordered queue needs an ordering_key and takes no delay_seconds or priority.' using errcode = 'TQ400';
    end if;
    if q.kind = 'standard' and exists (select 1 from jsonb_array_elements(rows) m where m ? 'ordering_key') then
      raise exception 'invalid_message: ordering_key needs an ordered queue.' using errcode = 'TQ400';
    end if;
    if exists (select 1 from jsonb_array_elements(rows) m where coalesce((m->>'delay_seconds')::numeric, 0) not between 0 and 1209600 or coalesce((m->>'priority')::numeric, 0) not between -100 and 100) then
      raise exception 'invalid_message: delay_seconds is 0 to 1209600 and priority is -100 to 100.' using errcode = 'TQ400';
    end if;

    with input as (
      select (m->>'n')::integer as n, (m->>'id')::uuid as mid, jsonb_build_object('body', m->'body') as payload,
        coalesce((m->>'priority')::integer, 0) as prio, coalesce((m->>'delay_seconds')::integer, 0) as delay, m->>'ordering_key' as okey
      from jsonb_array_elements(rows) m
    ), added as (
      insert into ${E}.job (id, name, data, priority, start_after, created_on, singleton_key, expire_seconds, deletion_seconds, keep_until,
        retry_limit, retry_delay, retry_backoff, retry_delay_max, policy, dead_letter, heartbeat_seconds)
      select i.mid, queue, i.payload, i.prio, ${E}.job_now() + i.delay * interval '1s',
        ${E}.job_now() + (statement_timestamp() - transaction_timestamp()) + i.n * interval '1 microsecond',
        i.okey, e.expire_seconds, e.deletion_seconds, ${E}.job_now() + (i.delay + e.retention_seconds) * interval '1s',
        e.retry_limit, e.retry_delay, e.retry_backoff, e.retry_delay_max, e.policy, e.dead_letter, e.heartbeat_seconds
      from input i order by i.okey, i.mid
      on conflict do nothing returning job.id
    ) select coalesce(array_agg(a.id), '{}') into stored from added a;

    -- A statement of its own, so it also sees a message that another call stored while the insert waited for it.
    return query
    with input as (
      select (m->>'n')::integer as n, (m->>'id')::uuid as mid, jsonb_build_object('body', m->'body') as payload from jsonb_array_elements(rows) m
    ), firsts as (
      select distinct on (i.mid) i.mid, i.n from input i order by i.mid, i.n
    )
    select i.n, i.mid, not (f.n = i.n and i.mid = any(stored)), coalesce(j.data is distinct from i.payload, false)
    from input i join firsts f on f.mid = i.mid
    left join ${E}.job j on j.name = queue and j.id = i.mid
    order by i.n;
  end $$;

  create or replace function ${Q}.send(queue text, body jsonb, options jsonb default '{}'::jsonb) returns uuid
  language plpgsql set search_path = pg_catalog as $$
  declare r record; unknown text;
  begin
    select k into unknown from jsonb_object_keys(options) k where k not in ('idempotency_key', 'ordering_key', 'delay_seconds', 'priority') limit 1;
    if unknown is not null then raise exception 'invalid_message: unknown option "%".', unknown using errcode = 'TQ400'; end if;
    select * into r from ${Q}.send_batch(queue, jsonb_build_array(options || jsonb_build_object('body', body)));
    if r.conflict then raise exception 'idempotency_conflict: this key was already used with another body.' using errcode = 'TQ409'; end if;
    return r.id;
  end $$;

  revoke all on schema ${Q}, ${E} from public;
  revoke all on all tables in schema ${Q} from public;
  revoke all on all tables in schema ${E} from public;
  revoke all on all functions in schema ${Q} from public;
  insert into ${Q}.meta (identity) values (${IDENTITY_SQL}) on conflict do nothing;
`;

/** The same id that truss_queue.message_id gives in SQL. */
export function messageId(queue, key) {
  const h = createHash("sha256").update(`${queue}:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
