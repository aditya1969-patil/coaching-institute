import { BadRequestException } from '@nestjs/common';

/**
 * Shared list-query helpers (PR7 features chunk 1: search/filter/sort/
 * export/pagination). Every list endpoint accepts the same vocabulary:
 *   search=<term>            free-text, endpoint decides which fields
 *   sort=<field>:asc|desc    field must be in the endpoint whitelist
 *   page=<n>&pageSize=<n>    opt-in server pagination; response becomes
 *                            { data, total, page, pageSize }
 *   limit/offset             legacy bounded paging, still honoured
 * Without `page`, endpoints keep returning a plain array so existing
 * callers (pickers, dashboards) do not break.
 */
export interface ListQuery {
  search?: string;
  sort?: string;
  page?: string;
  pageSize?: string;
  limit?: string;
  offset?: string;
}

export interface Paged<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

const MAX_PAGE_SIZE = 100;

export function parsePaging(q: ListQuery, defLimit = 100, maxLimit = 500) {
  const int = (v: string | undefined, label: string) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) {
      throw new BadRequestException(`${label} must be a positive integer`);
    }
    return n;
  };
  const page = int(q.page, 'page');
  const pageSize = Math.min(int(q.pageSize, 'pageSize') ?? 20, MAX_PAGE_SIZE);
  if (page !== undefined) {
    return { paged: true as const, page, pageSize, take: pageSize, skip: (page - 1) * pageSize };
  }
  const limit = int(q.limit, 'limit');
  const offset = q.offset === undefined ? 0 : Number(q.offset);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new BadRequestException('offset must be a non-negative integer');
  }
  return {
    paged: false as const,
    page: 1,
    pageSize,
    take: Math.min(limit ?? defLimit, maxLimit),
    skip: Math.min(offset, 100_000),
  };
}

// Returns T[] normally, Paged<T> when ?page= was given. Typed as any so
// existing callers/tests that consume the array shape keep compiling; the
// wire shape is documented above and covered by tests.
export function pagedResult<T>(rows: T[], total: number, p: ReturnType<typeof parsePaging>): any {
  if (!p.paged) return rows;
  return { data: rows, total, page: p.page, pageSize: p.pageSize };
}

/**
 * Whitelisted sort. `allowed` maps the public sort key to a Prisma orderBy
 * builder so callers can sort by relation fields (e.g. student name) without
 * exposing arbitrary column names.
 */
export function parseSort(
  sort: string | undefined,
  allowed: Record<string, (dir: 'asc' | 'desc') => any>,
  fallback: any,
) {
  if (!sort) return fallback;
  const [field, dirRaw] = sort.split(':');
  const dir = dirRaw ?? 'asc';
  if (dir !== 'asc' && dir !== 'desc') {
    throw new BadRequestException('sort direction must be asc or desc');
  }
  const build = allowed[field];
  if (!build) {
    throw new BadRequestException(
      `Cannot sort by "${field}". Allowed: ${Object.keys(allowed).join(', ')}`,
    );
  }
  return build(dir);
}

export function searchTerm(search?: string): string | undefined {
  const term = search?.trim().slice(0, 100);
  return term ? term : undefined;
}

/** Case-insensitive contains for a set of scalar fields (Prisma OR). */
export function searchOr(term: string | undefined, fields: string[]) {
  if (!term) return undefined;
  return fields.map((f) => ({ [f]: { contains: term, mode: 'insensitive' as const } }));
}

export function parseDateFilter(value: string | undefined, label: string): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`${label} must be a valid date`);
  return d;
}

/** Inclusive [from, to] range on a date field; `to` covers the whole day. */
export function dateRangeWhere(field: string, from?: string, to?: string) {
  const f = parseDateFilter(from, 'from');
  const t = parseDateFilter(to, 'to');
  if (!f && !t) return undefined;
  const range: any = {};
  if (f) range.gte = f;
  if (t) {
    // A bare YYYY-MM-DD means "that whole day", not midnight at its start.
    range.lt = /^\d{4}-\d{2}-\d{2}$/.test(to!)
      ? new Date(t.getTime() + 24 * 60 * 60 * 1000)
      : new Date(t.getTime() + 1);
  }
  return { [field]: range };
}
