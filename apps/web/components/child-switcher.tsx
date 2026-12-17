"use client";
import { SelectField } from "@/components/common";
import { useList } from "@/lib/hooks";
import { useRole } from "@/lib/store";

export interface ParentChild {
  childId: string;
  childName: string | null;
  status?: string;
}

/**
 * ACTIVE-linked children of the signed-in parent (PR7 item 3). Every
 * parent-facing list uses this so a parent with two children can reach
 * both — before, Tests/Homework/Certificates/Doubts only ever showed one.
 */
export function useParentChildren() {
  const role = useRole();
  const links = useList<ParentChild>(["parent-links", "mine"], "/parent-links/mine", role === "PARENT");
  const children = (links.data ?? []).filter((l) => l.status === "ACTIVE");
  return { children, isLoading: links.isLoading };
}

export const ALL_CHILDREN = "ALL";

/** "All children" + one entry per child. Renders nothing for 0/1 child. */
export function ChildSwitcher({
  value, onChange, kids,
}: {
  value: string;
  onChange: (v: string) => void;
  kids: ParentChild[];
}) {
  if (kids.length < 2) return null;
  return (
    <div className="w-56">
      <SelectField
        value={value}
        onChange={onChange}
        placeholder="All children"
        options={[
          { value: ALL_CHILDREN, label: "All children" },
          ...kids.map((c) => ({ value: c.childId, label: c.childName ?? "Child" })),
        ]}
      />
    </div>
  );
}
