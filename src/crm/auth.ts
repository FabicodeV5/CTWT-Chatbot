import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { supabase } from '../db/supabase.js';

export interface StaffActor {
  id: string | null;
  email: string;
  fullName: string;
  role: 'admin' | 'agent' | 'api_key';
  branch: string;
}

export type CrmRequest = Request & { staff?: StaffActor };

function isValidApiKey(candidate: string): boolean {
  if (!candidate || !env.CRM_API_KEY) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(env.CRM_API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function requireCrmOrStaffAuth(
  req: CrmRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = String(req.headers.authorization || '');
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerApiKey = String(req.headers['x-crm-api-key'] || '').trim();
  const candidateKey = bearerToken || headerApiKey;

  if (isValidApiKey(candidateKey)) {
    const requestedName = String(
      req.headers['x-staff-name'] || req.body?.staffName || 'CRM Admin'
    ).trim();
    req.staff = {
      id: null,
      email: 'api-key@ctwtech.local',
      fullName: requestedName || 'CRM Admin',
      role: 'api_key',
      branch: 'All',
    };
    next();
    return;
  }

  if (!bearerToken) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  try {
    const { data: userData, error: userError } = await supabase.auth.getUser(bearerToken);
    if (userError || !userData?.user) {
      res.status(401).json({ error: 'Invalid or expired session token' });
      return;
    }

    const { data: staffRow, error: staffError } = await supabase
      .from('staff_users')
      .select('id, email, full_name, role, branch, is_active')
      .eq('id', userData.user.id)
      .maybeSingle();

    if (staffError || !staffRow || !staffRow.is_active) {
      res.status(403).json({ error: 'Staff account is not active or not registered' });
      return;
    }

    req.staff = {
      id: staffRow.id,
      email: staffRow.email,
      fullName: staffRow.full_name,
      role: staffRow.role === 'admin' ? 'admin' : 'agent',
      branch: staffRow.branch || 'All',
    };
    next();
  } catch (err) {
    console.error('❌ [requireCrmOrStaffAuth] Error:', err);
    res.status(500).json({ error: 'Authentication verification failed' });
  }
}
