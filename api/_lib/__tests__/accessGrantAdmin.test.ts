// In passes mode the operator's admin cookie (set at /admin) counts as access,
// so they can open /admin, make the first pass and host demo rooms without a
// pass of their own. It carries no pass, so nothing is charged to a budget.

import { describe, it, expect, afterEach } from 'vitest';
import { hashPassword, signToken } from '../accessControl.ts';
import { resolveAccess, passOf } from '../accessGrant.ts';

const ADMIN_HASH = hashPassword('admin-passphrase');

describe('resolveAccess in passes mode, admin cookie', () => {
  afterEach(() => {
    delete process.env.ACCESS_MODE;
    delete process.env.ADMIN_PASSPHRASE_HASH;
  });

  it('grants admin access to a valid admin cookie, with no pass to charge', async () => {
    process.env.ACCESS_MODE = 'passes';
    process.env.ADMIN_PASSPHRASE_HASH = ADMIN_HASH;
    const grant = await resolveAccess({ cookies: { vp_admin: signToken(ADMIN_HASH, 'vp_admin') } });
    expect(grant).toEqual({ mode: 'admin' });
    expect(passOf(grant)).toBeNull();
  });

  it('refuses a forged admin cookie', async () => {
    process.env.ACCESS_MODE = 'passes';
    process.env.ADMIN_PASSPHRASE_HASH = ADMIN_HASH;
    const other = hashPassword('something-else');
    expect(await resolveAccess({ cookies: { vp_admin: signToken(other, 'vp_admin') } })).toBeNull();
  });

  it('refuses any admin cookie when no admin passphrase is configured', async () => {
    process.env.ACCESS_MODE = 'passes';
    process.env.ADMIN_PASSPHRASE_HASH = '';
    expect(await resolveAccess({ cookies: { vp_admin: signToken(ADMIN_HASH, 'vp_admin') } })).toBeNull();
  });

  it('refuses a request with no cookies', async () => {
    process.env.ACCESS_MODE = 'passes';
    process.env.ADMIN_PASSPHRASE_HASH = ADMIN_HASH;
    expect(await resolveAccess({ cookies: {} })).toBeNull();
  });
});
