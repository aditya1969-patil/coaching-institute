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
  onSuccess?: (data: T) => void;
  silentError?: boolean;
}

export function useApiMutation<T = unknown, V = unknown>(
  fn: (vars: V) => Promise<T>,
  opts: MutOpts<T> = {},
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (data) => {
      opts.invalidate?.forEach((k) => qc.invalidateQueries({ queryKey: k }));
      if (opts.success) toast.success(opts.success);
      opts.onSuccess?.(data);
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
      opts.invalidate.forEach((k) => opts.qc.invalidateQueries({ queryKey: k }));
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
