import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { supabase } from '../db/supabase.js';

export interface StaffIdentity {
  authType: 'staff_jwt' | 'api_key';
  id: string | null;
  email: string | null;
  fullName: string;
  role: 'admin' | 'agent';
  branch: string;
}

const requestStaffMap = new WeakMap<Request, StaffIdentity>();

export function setStaffUser(req: Request, staff: StaffIdentity): void {
  requestStaffMap.set(req, staff);
}

export function getStaffUser(req: Request): StaffIdentity {
  const found = requestStaffMap.get(req);
  if (!found) {
    throw new Error('Unauthenticated CRM request');
  }
  return found;
}

function matchesCrmApiKey(candidate: string): boolean {
  if (!candidate || !env.CRM_API_KEY) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(env.CRM_API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function requireCrmAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerApiKey =
    typeof req.headers['x-crm-api-key'] === 'string' ? req.headers['x-crm-api-key'].trim() : '';

  const rawToken = bearerToken || headerApiKey;
  if (!rawToken) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  // 1. Admin / CLI service key fallback
  if (matchesCrmApiKey(rawToken)) {
    const customName =
      typeof req.headers['x-staff-name'] === 'string' && req.headers['x-staff-name'].trim()
        ? req.headers['x-staff-name'].trim()
        : 'CTWT Admin';

    setStaffUser(req, {
      authType: 'api_key',
      id: null,
      email: null,
      fullName: customName,
      role: 'admin',
      branch: 'All',
    });
    next();
    return;
  }

  // 2. Individual Staff JWT via Supabase Auth
  if (!bearerToken) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { data: authData, error: authErr } = await supabase.auth.getUser(bearerToken);
  if (authErr || !authData?.user) {
    res.status(401).json({ error: 'Invalid or expired session token' });
    return;
  }

  const { data: staffRow, error: staffErr } = await supabase
    .from('staff_users')
    .select('id, email, full_name, role, branch, is_active')
    .eq('id', authData.user.id)
    .maybeSingle();

  if (staffErr || !staffRow || !staffRow.is_active) {
    res.status(403).json({ error: 'Account is not registered as active CTWT staff' });
    return;
  }

  setStaffUser(req, {
    authType: 'staff_jwt',
    id: staffRow.id,
    email: staffRow.email,
    fullName: staffRow.full_name,
    role: staffRow.role as 'admin' | 'agent',
    branch: staffRow.branch,
  });

  next();
}

export function requireAdminRole(req: Request, res: Response, next: NextFunction): void {
  const staff = requestStaffMap.get(req);
  if (!staff || staff.role !== 'admin') {
    res.status(403).json({ error: 'Admin privileges required' });
    return;
  }
  next();
}
