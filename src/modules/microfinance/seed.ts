import { ctx } from '../../core/context/index.js';
import { hashPassword } from '../../core/security/crypto.js';
import { MfBranch, MfUser } from './models.js';

/**
 * Staging/dev seed (roadmap A3): 2 branches and 4 users with FAKE names and phones (01700000000-style). Idempotent.
 * Passwords are given by the caller (never committed); users must change them at first login.
 */
export async function seedMfStaging(password: string): Promise<{ branches: string[]; users: string[] }> {
  const now = ctx().clock.now();
  const B = MfBranch();
  const ids: string[] = [];
  for (const [code, bn, en] of [['GLC', 'গলাচিপা শাখা', 'Galachipa'], ['DMK', 'দুমকি শাখা', 'Dumki']] as const) {
    const b = await B.findOneAndUpdate({ code }, { $setOnInsert: { code, name: { bn, en }, active: true, codeLocked: true, weeklyOffDays: ['fri'], createdAt: now, updatedAt: now } }, { upsert: true, new: true });
    ids.push(String(b!._id));
  }
  const defs = [
    ['+8801700000101', 'mf_super_admin', [0, 1], 'MF-SA-01', 'ডেমো মালিক', 'Demo Owner'],
    ['+8801700000102', 'mf_branch_manager', [0], 'MF-BM-01', 'ডেমো ম্যানেজার', 'Demo Manager'],
    ['+8801700000103', 'mf_field_staff', [0, 1], 'MF-FS-01', 'ডেমো মাঠকর্মী', 'Demo Staff'],
    ['+8801700000104', 'mf_viewer', [0, 1], 'MF-VW-01', 'ডেমো হিসাবরক্ষক', 'Demo Viewer'],
  ] as const;
  const U = MfUser();
  const users: string[] = [];
  for (const [phone, role, bi, code, bn, en] of defs) {
    if (await U.exists({ phone })) continue;
    await U.create({ phone, role, branchIds: bi.map((i) => ids[i]), employeeCode: code, name: { bn, en }, passwordHash: await hashPassword(password), mustChangePassword: true, active: true, createdAt: now, updatedAt: now });
    users.push(phone);
  }
  return { branches: ids, users };
}
