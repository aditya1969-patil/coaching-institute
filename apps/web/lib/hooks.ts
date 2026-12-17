"use client";
import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, asList, ApiError } from "./api";
import { useAuth } from "./store";

export function useList<T>(key: QueryKey, path: string, enabled = true) {
  const instituteId = useAuth((s) => s.activeInstituteId);
  return useQuery({
    queryKey: [...key, instituteId],
    queryFn: async () => asList<T>(await api(path)),
    enabled,
  });
}

export function useOne<T>(key: QueryKey, path: string, enabled = true) {
  const instituteId = useAuth((s) => s.activeInstituteId);
  return useQuery({ queryKey: [...key, instituteId], queryFn: () => api<T>(path), enabled });
}

interface MutOpts<T> {
  invalidate?: QueryKey[];
  success?: string;
  onSuccess?: (data: T) => void | Promise<void>;
  silentError?: boolean;
}

/**
 * Invalidate and WAIT for active queries to refetch. Fire-and-forget
 * invalidation was the stale-list + popup-before-screen bug: the success
 * toast and dialog close happened instantly while the list behind updated
 * seconds later (slow API), so the new record looked missing until the
 * page was re-entered. Awaiting keeps the mutation pending (submit button
 * loading) until the screen shows fresh data; only then do we close
 * dialogs / navigate / toast. Refetch errors are swallowed here: the
 * mutation itself succeeded, and the list query surfaces its own error
 * state — it must not turn into a second, misleading mutation error.
 */
export async function invalidateAndWait(
  qc: ReturnType<typeof useQueryClient>,
  keys: QueryKey[],
): Promise<void> {
  await Promise.all(
    keys.map((k) => qc.invalidateQueries({ queryKey: k }).catch(() => undefined)),
  );
}

export function useApiMutation<T = unknown, V = unknown>(
  fn: (vars: V) => Promise<T>,
  opts: MutOpts<T> = {},
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async (data) => {
      // Order matters (user rule): loading on click -> server -> list
      // updated on screen -> dialog close/navigation -> popup last.
      if (opts.invalidate?.length) await invalidateAndWait(qc, opts.invalidate);
      await opts.onSuccess?.(data);
      if (opts.success) toast.success(opts.success);
    },
    onError: (e) => {
      if (!opts.silentError) toast.error(e instanceof ApiError ? e.message : "Something went wrong. Please try again.");
    },
  });
}

/** Delete with Undo toast: delays the real DELETE for 5s; Undo cancels it. */
export function deleteWithUndo(opts: {
  label: string;
  onConfirm: () => Promise<unknown>;
  invalidate: QueryKey[];
  qc: ReturnType<typeof useQueryClient>;
}) {
  let cancelled = false;
  const timer = setTimeout(async () => {
    if (cancelled) return;
    try {
      await opts.onConfirm();
      await invalidateAndWait(opts.qc, opts.invalidate);
      toast.success(`${opts.label} deleted`);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Delete failed");
    }
  }, 5000);
  toast(`${opts.label} will be deleted`, {
    duration: 5000,
    action: { label: "Undo", onClick: () => { cancelled = true; clearTimeout(timer); toast.success("Delete cancelled"); } },
  });
}

export interface PagedResult<T> { data: T[]; total: number; page: number; pageSize: number }

/** Server-paginated list (?page=&pageSize= -> {data,total,page,pageSize}). */
export function usePagedList<T>(key: QueryKey, path: string, enabled = true) {
  const instituteId = useAuth((s) => s.activeInstituteId);
  return useQuery({
    queryKey: [...key, instituteId],
    queryFn: async (): Promise<PagedResult<T>> => {
      const raw = await api<PagedResult<T> | T[]>(path);
      if (Array.isArray(raw)) return { data: raw, total: raw.length, page: 1, pageSize: raw.length || 20 };
      return { data: raw.data ?? [], total: raw.total ?? 0, page: raw.page ?? 1, pageSize: raw.pageSize ?? 20 };
    },
    enabled,
    placeholderData: (prev) => prev,
  });
}
