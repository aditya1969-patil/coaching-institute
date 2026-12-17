import { computeLateFee, feeDayStart, LateFeePolicy } from '@coaching/shared';

/**
 * Late-fee accrual (PR7 chunk 5) — stored, not computed-on-read, so the
 * charge is a stable, auditable line on the instalment and collect /
 * outstanding / reports all read the same number. The hourly job calls
 * this for every institute; saving a policy calls it for that institute
 * immediately. Idempotent: lateFeeAmount only ever RISES to the policy
 * target (re-runs charge nothing extra, a policy softening never silently
 * refunds an accrued fee — waiver is the explicit path), and paid/waived
 * instalments are never touched (no retro-charge).
 */
export function policyOf(inst: {
  lateFeeEnabled?: boolean | null; lateFeeGraceDays?: number | null;
  lateFeeType?: string | null; lateFeeValue?: number | null;
}): LateFeePolicy {
  return {
    enabled: Boolean(inst.lateFeeEnabled),
    graceDays: inst.lateFeeGraceDays ?? 0,
    type: inst.lateFeeType === 'PERCENT' ? 'PERCENT' : 'FLAT',
    value: inst.lateFeeValue ?? 0,
  };
}

export async function accrueLateFees(
  prisma: any, now: Date = new Date(), instituteId?: string,
): Promise<number> {
  const institutes = await prisma.institute.findMany({
    where: { lateFeeEnabled: true, lateFeeValue: { gt: 0 }, ...(instituteId ? { id: instituteId } : {}) },
    select: {
      id: true, lateFeeEnabled: true, lateFeeGraceDays: true,
      lateFeeType: true, lateFeeValue: true,
    },
  });
  let changed = 0;
  for (const inst of institutes) {
    const policy = policyOf(inst);
    const rows = await prisma.feeInstallment.findMany({
      where: {
        instituteId: inst.id,
        status: { notIn: ['PAID', 'WAIVED'] },
        dueDate: { lt: feeDayStart(now) },
      },
      select: {
        id: true, amount: true, paidAmount: true, dueDate: true, status: true,
        lateFeeAmount: true, lateFeeWaived: true,
      },
      take: 5000,
    });
    for (const row of rows) {
      const target = computeLateFee(policy, row, now);
      if (target > (row.lateFeeAmount ?? 0)) {
        await prisma.feeInstallment.update({
          where: { id: row.id },
          data: { lateFeeAmount: target, version: { increment: 1 } },
        });
        changed += 1;
      }
    }
  }
  return changed;
}
