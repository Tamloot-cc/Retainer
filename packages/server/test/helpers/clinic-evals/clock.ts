import type { TestDatabase } from '../db.js';

/**
 * One clock for the evals (docs/specs/agents-rebuild-step-5.md §5.2). The
 * server, its workers and Postgres all read the time through it, so what is
 * stored, contact hours, send gaps, the end of free text and the times in a
 * prompt agree. It runs on from where it is set.
 */
const RealDate = Date;
let offset = 0;

export const realNow = () => RealDate.now();

const ShiftedDate = new Proxy(RealDate, {
  construct: (target, args: unknown[]) =>
    args.length ? Reflect.construct(target, args) : new target(target.now() + offset),
  apply: (target) => new target(target.now() + offset).toString(),
  get: (target, key) =>
    key === 'now' ? () => target.now() + offset : Reflect.get(target, key, target),
});

const FUNCTIONS = ['now', 'clock_timestamp', 'statement_timestamp', 'transaction_timestamp'];

/**
 * Puts the clock in front of Postgres's own. Every function of the database
 * keeps its pinned path, with the clock before it, and every default is set
 * again, since it was bound to the real one when its table was made.
 */
export async function startClock(db: TestDatabase) {
  const admin = db.connectUrl(db.url);
  await admin.unsafe(`
    create schema clock;
    create table clock.shift(ms bigint not null);
    insert into clock.shift values(0);
    grant usage on schema clock to public;
    grant select on clock.shift to public;
    ${FUNCTIONS.map(
      (name) => `create function clock.${name}() returns timestamptz
        language sql ${name === 'clock_timestamp' ? 'volatile' : 'stable'} as
        $$ select pg_catalog.${name}() + (select ms from clock.shift) * interval '1 millisecond' $$;`,
    ).join('\n')}
    do $do$
    declare item record;
    begin
      execute format('alter database %I set search_path = clock, pg_catalog, public', current_database());
      for item in
        select p.oid::regprocedure as name, substr(c.setting, length('search_path=') + 1) as path
        from pg_proc p cross join lateral unnest(p.proconfig) c(setting)
        where c.setting like 'search_path=%'
      loop
        execute format('alter function %s set search_path = clock, %s', item.name, item.path);
      end loop;
      for item in
        select d.adrelid::regclass as tab, a.attname as col, pg_get_expr(d.adbin, d.adrelid) as value
        from pg_attrdef d join pg_attribute a on a.attrelid=d.adrelid and a.attnum=d.adnum
        where a.attgenerated='' and pg_get_expr(d.adbin, d.adrelid) ~ '(now|_timestamp)\\(\\)'
      loop
        execute format('alter table %s alter column %I set default %s', item.tab, item.col,
          regexp_replace(item.value, '\\m(${FUNCTIONS.join('|')})\\(\\)', 'clock.\\1()', 'g'));
      end loop;
    end $do$;`);
  globalThis.Date = ShiftedDate;

  const shift = async (ms: number) => {
    offset = Math.round(ms);
    await admin`update clock.shift set ms=${offset}`;
  };
  return {
    now: () => new Date(),
    /** Sets the time. */
    set: (at: string | number) => shift(new RealDate(at).getTime() - RealDate.now()),
    stop() {
      offset = 0;
      globalThis.Date = RealDate;
    },
  };
}
export type Clock = Awaited<ReturnType<typeof startClock>>;
