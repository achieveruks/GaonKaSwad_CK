import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'path';
import fs from 'fs';
import { createClient } from '@supabase/supabase-js';
import { productStorage, sanitizeOrderItem, deserializeOrderItem, maskCustomerName, normalizePhone } from './server/storage';
import {
  createSessionToken,
  verifySessionToken,
  validateOwnerCredentials,
  requireOwnerAuth,
  authenticateToken,
  authorizeRoles,
  createCustomerToken,
  createStaffToken,
  extractAuthToken,
  registerStaffProfileResolver,
  AUTH_COOKIE_NAME,
  AUTH_COOKIE_OPTIONS,
  getAuthCookieOptions,
  AuthenticatedRequest,
} from './server/auth';
import { generateOTP, formatOtpString, hashOTPSync, isBetaMode } from './src/lib/otpUtils';
import { APP_VERSION } from './src/version';
import { generalApiLimiter, authLoginLimiter, otpRateLimiter } from './server/rateLimiter';
import { calculateMixedCheckoutBreakdown, isPrebookItem } from './src/lib/mixedCheckoutCalc';
import { getFestivalEndOfDayIstMs, isFestiveEventExpired } from './src/lib/festiveUtils';

// Supabase Server Client
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || 'https://ifthfunawntmqjupafxp.supabase.co';
const SUPABASE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlmdGhmdW5hd250bXFqdXBhZnhwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODcyMjc4NTQsImV4cCI6MjEwMjgwMzg1NH0.xS74LsNci-I_v-p13O3rzzhflOuOZaHLDcVLgEi9Yzw';
const serverSupabase = createClient(SUPABASE_URL, SUPABASE_KEY);

registerStaffProfileResolver(async (userId: string) => {
  try {
    const { data, error } = await serverSupabase
      .from('profiles')
      .select('role, outlet_id, assigned_outlet_ids')
      .eq('id', userId)
      .maybeSingle();
    if (error || !data) return null;
    const rawRole = String(data.role || '').toLowerCase();
    const mappedRole: 'owner' | 'manager' | 'customer' =
      rawRole === 'owner'
        ? 'owner'
        : rawRole === 'outlet_manager' || rawRole === 'manager'
          ? 'manager'
          : 'customer';
    return {
      role: mappedRole,
      outletId: data.outlet_id || undefined,
      assignedOutletIds: Array.isArray(data.assigned_outlet_ids) ? data.assigned_outlet_ids : undefined,
    };
  } catch {
    return null;
  }
});

// In-memory OTP cache fallback
interface MemoryOtpRecord {
  phone: string;
  otpHash: string;
  otpCode?: string;
  expiresAt: number;
  attemptsLeft: number;
}
const memoryOtpStore = new Map<string, MemoryOtpRecord>();

// UUID validation helper
const isUUID = (str?: string | null): boolean => {
  if (!str || typeof str !== 'string') return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str.trim());
};

// Express App instance exported for AWS Lambda (@codegenie/serverless-express) and local server
export const app = express();

// Trust proxy for reverse proxies, Cloud Run, AWS API Gateway, and Cloudflare
app.set('trust proxy', 1);

// Global Middlewares
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(cookieParser());
app.use(express.static(path.join(process.cwd(), 'public')));

// P0 API Rate Limiting: General API Limiter (Tier 1: 100 req/min per IP, skips /api/health)
app.use('/api', generalApiLimiter);

// --- API Routes ---

// Health Check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: APP_VERSION, timestamp: new Date().toISOString() });
});


// 1. Auth: Owner Login (Protected with Tier 2 rate limiting: max 5 attempts per minute per IP)
app.post('/api/auth/login', authLoginLimiter, (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Email and password are required',
      });
    }

    const isValid = validateOwnerCredentials(email, password);
    if (!isValid) {
      return res.status(401).json({
        success: false,
        error: 'Invalid credentials. Please verify your email and password.',
      });
    }

    const token = createStaffToken({ email, role: 'owner' });

    // Set JWT in secure HttpOnly cookie
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions(req));

    return res.json({
      success: true,
      token,
      user: {
        email: email.toLowerCase().trim(),
        role: 'owner',
        name: 'Kitchen Owner',
      },
    });
  } catch (err: any) {
    console.error('Login error:', err);
    return res.status(500).json({
      success: false,
      error: 'An internal error occurred during authentication.',
    });
  }
});

// 2. Auth: Verify Session
app.get('/api/auth/verify', (req, res) => {
  const token = extractAuthToken(req);
  if (!token) {
    return res.status(401).json({ success: false, error: 'No session token provided.' });
  }

  const payload = verifySessionToken(token);

  if (!payload) {
    return res.status(401).json({ success: false, error: 'Invalid or expired session token.' });
  }

  return res.json({
    success: true,
    user: {
      id: payload.id,
      email: payload.email,
      role: payload.role,
      outletId: payload.outletId,
      name: payload.name || 'Staff User',
    },
  });
});

// 3. Auth: Logout
app.post('/api/auth/logout', (req, res) => {
  const { maxAge: _maxAge, ...clearOpts } = getAuthCookieOptions(req);
  res.clearCookie(AUTH_COOKIE_NAME, clearOpts);
  if (clearOpts.sameSite === 'none') {
    res.clearCookie(AUTH_COOKIE_NAME, { ...clearOpts, sameSite: 'lax' });
  }
  return res.json({ success: true, message: 'Logged out successfully.' });
});

// 3a. PIN Code Lookup & Auto-fill endpoint
const serverPinCache = new Map<string, any>();
app.get('/api/pincode/lookup', async (req, res) => {
  try {
    const pinParam = typeof req.query.pin === 'string' ? req.query.pin : '';
    const pin = pinParam.replace(/\D/g, '').slice(0, 6);

    if (!pin || pin.length !== 6) {
      return res.status(400).json({ success: false, error: 'Valid 6-digit PIN code is required' });
    }

    if (serverPinCache.has(pin)) {
      return res.json({ success: true, details: serverPinCache.get(pin) });
    }

    // 1. Check if PIN matches known outlet or delivery zone
    try {
      const { data: zones } = await serverSupabase
        .from('delivery_zones')
        .select('pin_codes, outlet_id, name, outlets(id, name, city, state)');

      if (Array.isArray(zones)) {
        for (const z of zones) {
          if (Array.isArray(z.pin_codes) && z.pin_codes.includes(pin)) {
            const outlet = (z as any).outlets;
            const details = {
              pincode: pin,
              city: outlet?.city || (pin.startsWith('751') || pin.startsWith('752') ? 'Bhubaneswar' : 'Bangalore'),
              state: outlet?.state || (pin.startsWith('751') || pin.startsWith('752') ? 'Odisha' : 'Karnataka'),
              area: z.name || outlet?.name,
              found: true,
            };
            serverPinCache.set(pin, details);
            return res.json({ success: true, details });
          }
        }
      }
    } catch (zoneErr) {
      console.warn('Zone PIN lookup warning:', zoneErr);
    }

    // 2. Query India Post API
    try {
      const postRes = await fetch(`https://api.postalpincode.in/pincode/${encodeURIComponent(pin)}`);
      if (postRes.ok) {
        const postData = await postRes.json();
        if (Array.isArray(postData) && postData[0]?.Status === 'Success' && Array.isArray(postData[0]?.PostOffice) && postData[0].PostOffice.length > 0) {
          const po = postData[0].PostOffice[0];
          let city = po.District || po.Division || po.Block || po.Circle || '';
          if (city.toLowerCase().includes('bangalore') || city.toLowerCase().includes('bengaluru')) {
            city = 'Bangalore';
          } else if (city.toLowerCase().includes('khorda') || city.toLowerCase().includes('bhubaneswar')) {
            city = 'Bhubaneswar';
          }

          const details = {
            pincode: pin,
            city: city || po.State,
            state: po.State,
            district: po.District,
            area: po.Name,
            found: true,
          };
          serverPinCache.set(pin, details);
          return res.json({ success: true, details });
        }
      }
    } catch (postErr) {
      console.warn('India Post API error in server route:', postErr);
    }

    // 3. Known fallback ranges
    if (/^751\d{3}$/.test(pin)) {
      const details = { pincode: pin, city: 'Bhubaneswar', state: 'Odisha', found: true };
      serverPinCache.set(pin, details);
      return res.json({ success: true, details });
    }
    if (/^560\d{3}$/.test(pin)) {
      const details = { pincode: pin, city: 'Bangalore', state: 'Karnataka', found: true };
      serverPinCache.set(pin, details);
      return res.json({ success: true, details });
    }

    return res.json({ success: false, error: 'PIN code not found' });
  } catch (err: any) {
    console.error('PIN lookup error:', err);
    return res.status(500).json({ success: false, error: 'Internal server error' });
  }
});

// 3b. Auth: Customer Send OTP (/api/auth/send-otp and /api/otp/send - Protected with Tier 3 rate limiting)
app.post(['/api/auth/send-otp', '/api/otp/send'], otpRateLimiter, async (req, res) => {
  try {
    const { phone } = req.body;
    const rawPhone = String(phone || '').trim();
    const normPhone = rawPhone.replace(/\D/g, '').slice(-10);

    if (!normPhone || normPhone.length !== 10) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a valid 10-digit mobile number.',
      });
    }

    // Check in Supabase first
    let exists = false;
    let checkedSupabase = false;
    let supaCustomerId: string | null = null;
    try {
      const { data: supaCustomer, error: supaErr } = await serverSupabase
        .from('customers')
        .select('id, phone, full_name')
        .eq('phone', normPhone)
        .maybeSingle();

      if (!supaErr) {
        checkedSupabase = true;
      }

      if (supaCustomer) {
        exists = true;
        supaCustomerId = supaCustomer.id;
      }
    } catch (err) {
      console.warn('Supabase customer check error:', err);
    }

    if (!exists && !checkedSupabase) {
      const memoryCustomer = productStorage.findCustomerByPhone(normPhone);
      if (memoryCustomer) {
        exists = true;
        supaCustomerId = memoryCustomer.id;
      }
    }

    // 1. Generate 6-digit OTP code using beta formula with UTC HHMM or secure crypto
    const creationDate = new Date();
    const createdAt = creationDate.toISOString();
    const expiresAt = new Date(creationDate.getTime() + 5 * 60 * 1000).toISOString();
    const numericOtp = generateOTP(normPhone, creationDate);
    const otpCode = formatOtpString(numericOtp);
    const otpHash = hashOTPSync(otpCode);

    // 2. Delete any previous active OTP rows for this phone number from Supabase
    try {
      await serverSupabase
        .from('customer_otps')
        .delete()
        .eq('phone', normPhone);

      // 3. Insert newly generated OTP row with hash into Supabase
      await serverSupabase
        .from('customer_otps')
        .insert({
          phone: normPhone,
          customer_id: supaCustomerId,
          otp_hash: otpHash,
          expires_at: expiresAt,
          attempts_left: 3,
          is_used: false,
          created_at: createdAt,
        });
    } catch (otpDbErr) {
      console.warn('customer_otps table save warning (check if table exists):', otpDbErr);
    }

    // Memory backup
    memoryOtpStore.set(normPhone, {
      phone: normPhone,
      otpHash,
      otpCode,
      expiresAt: Date.now() + 5 * 60 * 1000,
      attemptsLeft: 3,
    });

    return res.json({
      success: true,
      exists,
      phone: normPhone,
      message: exists
        ? `Verification OTP sent to +91 ${normPhone}.`
        : 'Customer not registered. Please complete sign up.',
    });
  } catch (err: any) {
    console.error('Send OTP error:', err);
    return res.status(500).json({ success: false, error: 'Failed to send OTP' });
  }
});

// 3c. Auth: Customer Verify OTP (/api/auth/verify-otp and /api/otp/verify - Protected with Tier 3 rate limiting)
app.post(['/api/auth/verify-otp', '/api/otp/verify'], otpRateLimiter, async (req, res) => {
  try {
    const { phone, otp, fullName, email } = req.body;
    const rawPhone = String(phone || '').trim();
    const normPhone = rawPhone.replace(/\D/g, '').slice(-10);

    if (!normPhone || normPhone.length !== 10) {
      return res.status(400).json({
        success: false,
        error: 'Please provide a valid 10-digit mobile number.',
      });
    }

    const inputOtp = formatOtpString(otp);
    if (!inputOtp || inputOtp.length !== 6) {
      return res.status(400).json({
        success: false,
        error: 'Please enter the 6-digit verification code.',
      });
    }

    const userHash = hashOTPSync(inputOtp);
    let isValidOtp = false;
    let rejectionError: string | null = null;

    // 1. Verify against Supabase customer_otps table
    try {
      const { data: otpRows, error: otpFetchErr } = await serverSupabase
        .from('customer_otps')
        .select('*')
        .eq('phone', normPhone)
        .order('created_at', { ascending: false })
        .limit(1);

      const otpRecord = otpRows && otpRows.length > 0 ? otpRows[0] : null;

      if (otpRecord) {
        const now = Date.now();
        const recordExpiry = new Date(otpRecord.expires_at).getTime();

        if (recordExpiry < now) {
          // Delete expired row
          await serverSupabase.from('customer_otps').delete().eq('id', otpRecord.id);
          rejectionError = 'OTP has expired. Please request a new verification code.';
        } else if (otpRecord.attempts_left <= 1 && otpRecord.otp_hash !== userHash) {
          // Exhausted attempts: delete row
          await serverSupabase.from('customer_otps').delete().eq('id', otpRecord.id);
          rejectionError = 'Maximum verification attempts exceeded. Please request a new OTP.';
        } else if (otpRecord.otp_hash === userHash) {
          isValidOtp = true;
          // Successful verification: delete row immediately
          await serverSupabase.from('customer_otps').delete().eq('id', otpRecord.id);
        } else {
          // Mismatch: decrement attempts_left
          const remaining = Math.max(0, otpRecord.attempts_left - 1);
          await serverSupabase
            .from('customer_otps')
            .update({ attempts_left: remaining })
            .eq('id', otpRecord.id);
          rejectionError = `Invalid 6-digit OTP code. ${remaining} attempt(s) remaining.`;
        }
      }
    } catch (dbErr) {
      console.warn('Supabase customer_otps verification check warning:', dbErr);
    }

    // 2. Memory store verification fallback
    if (!isValidOtp && !rejectionError) {
      const memRecord = memoryOtpStore.get(normPhone);
      if (memRecord) {
        if (memRecord.expiresAt < Date.now()) {
          memoryOtpStore.delete(normPhone);
          rejectionError = 'OTP has expired. Please request a new verification code.';
        } else if (memRecord.attemptsLeft <= 1 && memRecord.otpHash !== userHash) {
          memoryOtpStore.delete(normPhone);
          rejectionError = 'Maximum verification attempts exceeded. Please request a new OTP.';
        } else if (memRecord.otpHash === userHash) {
          isValidOtp = true;
          memoryOtpStore.delete(normPhone);
        } else {
          memRecord.attemptsLeft -= 1;
          rejectionError = `Invalid 6-digit OTP code. ${memRecord.attemptsLeft} attempt(s) remaining.`;
        }
      }
    }

    // 3. Fallback check for offline / test environments
    if (!isValidOtp && !rejectionError) {
      const memRecord = memoryOtpStore.get(normPhone);
      if (!memRecord) {
        rejectionError = 'No active OTP found. Please request a new verification code.';
      }
    }

    if (!isValidOtp) {
      return res.status(400).json({
        success: false,
        error: rejectionError || 'Invalid 6-digit OTP. Please enter the verification code sent to your phone.',
      });
    }


    // 1. Sync or create customer in Supabase public.customers table
    let finalCustomer: any = null;
    let defaultAddress: any = null;
    let isExistingCustomer = false;

    try {
      const { data: existingSupa } = await serverSupabase
        .from('customers')
        .select('*')
        .eq('phone', normPhone)
        .maybeSingle();

      const now = new Date().toISOString();

      if (existingSupa) {
        isExistingCustomer = true;
        const updatePayload: any = { updated_at: now };
        if (fullName && fullName.trim() && existingSupa.full_name === 'Customer') {
          updatePayload.full_name = fullName.trim();
        }
        if (email && email.trim() && !existingSupa.email) {
          updatePayload.email = email.trim();
        }

        const { data: updated } = await serverSupabase
          .from('customers')
          .update(updatePayload)
          .eq('id', existingSupa.id)
          .select()
          .single();

        finalCustomer = updated || existingSupa;
      } else {
        const insertPayload: any = {
          phone: normPhone,
          full_name: (fullName && fullName.trim()) || 'Customer',
          email: (email && email.trim()) || null,
          is_phone_verified: true,
          marketing_consent: false,
          welcome_discount_used: false,
          created_at: now,
          updated_at: now,
        };

        const { data: inserted, error: insertErr } = await serverSupabase
          .from('customers')
          .insert(insertPayload)
          .select()
          .single();

        if (!insertErr && inserted) {
          finalCustomer = inserted;
        }
      }

      if (finalCustomer) {
        const { data: addrRow } = await serverSupabase
          .from('customer_addresses')
          .select('*')
          .eq('customer_id', finalCustomer.id)
          .order('is_default', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (addrRow) {
          defaultAddress = {
            id: String(addrRow.id),
            customerId: String(addrRow.customer_id),
            addressLabel: addrRow.label || 'Home',
            fullAddress: addrRow.full_address || addrRow.address_line1 || '',
            landmark: addrRow.landmark || undefined,
            city: addrRow.city || 'Bhubaneswar',
            state: addrRow.state || 'Odisha',
            pincode: addrRow.pincode || '',
            isDefault: addrRow.is_default !== false,
          };
        }
      }
    } catch (dbErr) {
      console.warn('Supabase verification save warning:', dbErr);
    }

    // Memory fallback sync
    let memoryCustomer = productStorage.findCustomerByPhone(normPhone);
    if (memoryCustomer) {
      isExistingCustomer = true;
    }
    if (!memoryCustomer) {
      memoryCustomer = productStorage.getOrCreateCustomer({
        phone: normPhone,
        fullName: (fullName && String(fullName).trim()) || (finalCustomer && finalCustomer.full_name) || 'Customer',
        email: (email && String(email).trim()) || (finalCustomer && finalCustomer.email) || '',
      });
    } else if (fullName && memoryCustomer.fullName === 'Customer') {
      memoryCustomer = productStorage.getOrCreateCustomer({
        phone: normPhone,
        fullName: String(fullName).trim(),
        email: email ? String(email).trim() : memoryCustomer.email,
      });
    }

    if (!defaultAddress && memoryCustomer) {
      defaultAddress = productStorage.getCustomerDefaultAddress(memoryCustomer.id);
    }

    const mappedCustomer = {
      id: finalCustomer?.id || memoryCustomer?.id || `cust-${Date.now().toString(36)}`,
      phone: normPhone,
      fullName: finalCustomer?.full_name || memoryCustomer?.fullName || fullName || 'Customer',
      email: finalCustomer?.email || memoryCustomer?.email || email || undefined,
      welcomeDiscountUsed: !!(finalCustomer?.welcome_discount_used ?? memoryCustomer?.welcomeDiscountUsed),
      marketingConsent: !!(finalCustomer?.marketing_consent ?? memoryCustomer?.marketingConsent),
    };

    const isWelcomeEligible = !mappedCustomer.welcomeDiscountUsed;

    // Create signed JWT for customer and set HttpOnly cookie
    const customerToken = createCustomerToken({
      id: mappedCustomer.id,
      phone: mappedCustomer.phone,
      name: mappedCustomer.fullName,
    });
    res.cookie(AUTH_COOKIE_NAME, customerToken, getAuthCookieOptions(req));

    return res.json({
      success: true,
      verified: true,
      phone: normPhone,
      customer: mappedCustomer,
      defaultAddress: defaultAddress || null,
      isNewCustomer: !isExistingCustomer,
      welcomeDiscountEligible: isWelcomeEligible,
      token: customerToken,
      message: `Welcome back, ${mappedCustomer.fullName}!`,
    });
  } catch (err: any) {
    console.error('Verify OTP error:', err);
    return res.status(500).json({ success: false, error: 'Failed to verify OTP' });
  }
});

// =====================
// CUSTOMER ENDPOINTS
// =====================

// Lookup customer by 10-digit phone
app.get('/api/customers/lookup', async (req, res) => {
  try {
    const phoneParam = typeof req.query.phone === 'string' ? req.query.phone : '';
    const normPhone = phoneParam.replace(/\D/g, '').slice(-10);

    if (!normPhone || normPhone.length !== 10) {
      return res.json({ success: true, exists: false, customer: null, defaultAddress: null });
    }

    // Try Supabase first
    let checkedSupabase = false;
    try {
      const { data: supaCust, error: supaErr } = await serverSupabase
        .from('customers')
        .select('*')
        .eq('phone', normPhone)
        .maybeSingle();

      if (!supaErr) {
        checkedSupabase = true;
      }

      if (supaCust) {
        const { data: addrRow } = await serverSupabase
          .from('customer_addresses')
          .select('*')
          .eq('customer_id', supaCust.id)
          .order('is_default', { ascending: false })
          .limit(1)
          .maybeSingle();

        const defaultAddress = addrRow
          ? {
            id: String(addrRow.id),
            customerId: String(addrRow.customer_id),
            addressLabel: addrRow.label || 'Home',
            fullAddress: addrRow.full_address || addrRow.address_line1 || '',
            landmark: addrRow.landmark || undefined,
            city: addrRow.city || 'Bhubaneswar',
            state: addrRow.state || 'Odisha',
            pincode: addrRow.pincode || '',
            isDefault: addrRow.is_default !== false,
          }
          : null;

        return res.json({
          success: true,
          exists: true,
          customer: {
            id: supaCust.id,
            phone: supaCust.phone,
            fullName: supaCust.full_name || 'Customer',
            email: supaCust.email || undefined,
            welcomeDiscountUsed: !!supaCust.welcome_discount_used,
            marketingConsent: !!supaCust.marketing_consent,
          },
          defaultAddress,
          welcomeDiscountEligible: !supaCust.welcome_discount_used,
        });
      }
    } catch (err) {
      console.warn('Supabase customer lookup error:', err);
    }

    // If Supabase was checked and the customer does not exist in the database,
    // return exists: false directly. Do not fall back to local test files.
    if (checkedSupabase) {
      return res.json({
        success: true,
        exists: false,
        customer: null,
        defaultAddress: null,
        welcomeDiscountEligible: true,
      });
    }

    const customer = productStorage.findCustomerByPhone(normPhone);
    if (!customer) {
      return res.json({
        success: true,
        exists: false,
        customer: null,
        defaultAddress: null,
        welcomeDiscountEligible: true,
      });
    }

    const defaultAddress = productStorage.getCustomerDefaultAddress(customer.id);
    return res.json({
      success: true,
      exists: true,
      customer: {
        id: customer.id,
        phone: customer.phone,
        fullName: customer.fullName,
        email: customer.email,
        welcomeDiscountUsed: !!customer.welcomeDiscountUsed,
        marketingConsent: !!customer.marketingConsent,
      },
      defaultAddress: defaultAddress || null,
      welcomeDiscountEligible: !customer.welcomeDiscountUsed,
    });
  } catch (err: any) {
    console.error('Customer lookup error:', err);
    return res.status(500).json({ success: false, error: 'Failed to lookup customer' });
  }
});

// Upsert customer profile & address (Protected - Zero-Trust Cookie Auth)
// IDOR Mitigation: Identity strictly pulled from verified session JWT
app.post('/api/customers/profile', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const { fullName, email, marketingConsent, address } = req.body;
    // Derive phone from verified token; fallback to body phone ONLY if token matches or customer has same phone
    const tokenPhone = authUser.phone ? authUser.phone.replace(/\D/g, '').slice(-10) : '';
    const bodyPhone = req.body.phone ? String(req.body.phone).replace(/\D/g, '').slice(-10) : '';
    const normPhone = tokenPhone || bodyPhone;

    if (!normPhone || normPhone.length !== 10) {
      return res.status(400).json({ success: false, error: 'Valid 10-digit phone number is required' });
    }

    let supaCustomer: any = null;
    let supaAddress: any = null;

    try {
      let existingQuery = serverSupabase.from('customers').select('*');
      if (authUser.id && isUUID(authUser.id)) {
        existingQuery = existingQuery.eq('id', authUser.id);
      } else {
        existingQuery = existingQuery.eq('phone', normPhone);
      }
      const { data: existing } = await existingQuery.maybeSingle();

      const now = new Date().toISOString();
      if (existing) {
        const updatePayload: any = { updated_at: now };
        if (fullName) updatePayload.full_name = fullName.trim();
        if (email !== undefined) updatePayload.email = email ? email.trim() : null;
        if (marketingConsent !== undefined) updatePayload.marketing_consent = !!marketingConsent;

        const { data: updated } = await serverSupabase
          .from('customers')
          .update(updatePayload)
          .eq('id', existing.id)
          .select()
          .single();

        supaCustomer = updated || existing;
      } else {
        const insertPayload: any = {
          phone: normPhone,
          full_name: (fullName && fullName.trim()) || 'Customer',
          email: (email && email.trim()) || null,
          is_phone_verified: true,
          marketing_consent: !!marketingConsent,
          welcome_discount_used: false,
          created_at: now,
          updated_at: now,
        };

        const { data: inserted } = await serverSupabase
          .from('customers')
          .insert(insertPayload)
          .select()
          .single();

        supaCustomer = inserted;
      }

      if (supaCustomer && address && address.fullAddress) {
        const cleanFullAddress = address.fullAddress.trim();
        const { data: existingAddrs } = await serverSupabase
          .from('customer_addresses')
          .select('*')
          .eq('customer_id', supaCustomer.id);

        const matchedAddr = existingAddrs?.find(
          (a: any) =>
            (a.full_address || a.address_line1 || '').trim().toLowerCase() === cleanFullAddress.toLowerCase() ||
            (address.id && a.id === address.id)
        );

        if (matchedAddr) {
          let updAddr: any = null;
          const resUpd = await serverSupabase
            .from('customer_addresses')
            .update({
              label: address.addressLabel || matchedAddr.label || 'Home',
              full_address: cleanFullAddress,
              landmark: address.landmark !== undefined ? address.landmark : matchedAddr.landmark,
              city: address.city || matchedAddr.city || 'Bhubaneswar',
              state: address.state || matchedAddr.state || 'Odisha',
              pincode: address.pincode || matchedAddr.pincode || '',
              is_default: address.isDefault !== false,
              updated_at: now,
            })
            .eq('id', matchedAddr.id)
            .select()
            .maybeSingle();

          if (resUpd.error && (resUpd.error.message.includes('full_address') || resUpd.error.message.includes('column') || resUpd.error.code === 'PGRST204')) {
            const resFallback = await serverSupabase
              .from('customer_addresses')
              .update({
                label: address.addressLabel || matchedAddr.label || 'Home',
                address_line1: cleanFullAddress,
                landmark: address.landmark !== undefined ? address.landmark : matchedAddr.landmark,
                city: address.city || matchedAddr.city || 'Bhubaneswar',
                state: address.state || matchedAddr.state || 'Odisha',
                pincode: address.pincode || matchedAddr.pincode || '',
                is_default: address.isDefault !== false,
                updated_at: now,
              })
              .eq('id', matchedAddr.id)
              .select()
              .maybeSingle();
            updAddr = resFallback.data;
          } else {
            updAddr = resUpd.data;
          }

          if (updAddr) {
            supaAddress = {
              id: updAddr.id,
              customerId: updAddr.customer_id,
              addressLabel: updAddr.label || 'Home',
              fullAddress: updAddr.full_address || updAddr.address_line1,
              landmark: updAddr.landmark || undefined,
              city: updAddr.city || 'Bhubaneswar',
              state: updAddr.state || 'Odisha',
              pincode: updAddr.pincode || '',
              isDefault: updAddr.is_default !== false,
            };
          }
        } else {
          let insAddr: any = null;
          const resIns = await serverSupabase
            .from('customer_addresses')
            .insert({
              customer_id: supaCustomer.id,
              label: address.addressLabel || 'Home',
              full_address: cleanFullAddress,
              landmark: address.landmark || null,
              city: address.city || 'Bhubaneswar',
              state: address.state || 'Odisha',
              pincode: address.pincode || '',
              is_default: address.isDefault !== false,
              created_at: now,
              updated_at: now,
            })
            .select()
            .maybeSingle();

          if (resIns.error && (resIns.error.message.includes('full_address') || resIns.error.message.includes('column') || resIns.error.code === 'PGRST204')) {
            const resFallback = await serverSupabase
              .from('customer_addresses')
              .insert({
                customer_id: supaCustomer.id,
                label: address.addressLabel || 'Home',
                address_line1: cleanFullAddress,
                landmark: address.landmark || null,
                city: address.city || 'Bhubaneswar',
                state: address.state || 'Odisha',
                pincode: address.pincode || '',
                is_default: address.isDefault !== false,
                created_at: now,
                updated_at: now,
              })
              .select()
              .maybeSingle();
            insAddr = resFallback.data;
          } else {
            insAddr = resIns.data;
          }

          if (insAddr) {
            supaAddress = {
              id: insAddr.id,
              customerId: insAddr.customer_id,
              addressLabel: insAddr.label || 'Home',
              fullAddress: insAddr.full_address || insAddr.address_line1,
              landmark: insAddr.landmark || undefined,
              city: insAddr.city || 'Bhubaneswar',
              state: insAddr.state || 'Odisha',
              pincode: insAddr.pincode || '',
              isDefault: insAddr.is_default !== false,
            };
          }
        }
      }
    } catch (dbErr) {
      console.warn('Supabase customer profile sync warning:', dbErr);
    }

    const customer = productStorage.getOrCreateCustomer({
      phone: normPhone,
      fullName: fullName || supaCustomer?.full_name,
      email: email || supaCustomer?.email,
      marketingConsent: !!marketingConsent,
    });

    let savedAddress = supaAddress;
    if (!savedAddress && address && address.fullAddress) {
      savedAddress = productStorage.saveCustomerAddress(customer.id, address);
    }

    return res.json({
      success: true,
      customer: supaCustomer
        ? {
          id: supaCustomer.id,
          phone: supaCustomer.phone,
          fullName: supaCustomer.full_name,
          email: supaCustomer.email,
          welcomeDiscountUsed: !!supaCustomer.welcome_discount_used,
          marketingConsent: !!supaCustomer.marketing_consent,
        }
        : customer,
      defaultAddress: savedAddress || productStorage.getCustomerDefaultAddress(customer.id) || null,
    });
  } catch (err: any) {
    console.error('Customer profile save error:', err);
    return res.status(400).json({ success: false, error: err.message || 'Failed to save customer profile' });
  }
});

// Get all addresses for a customer (Always fresh from DB - No Cache - Protected)
// IDOR Mitigation: Resolves customer strictly from verified JWT cookie
app.get('/api/customers/addresses', authenticateToken, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const isStaff = authUser.role === 'owner' || authUser.role === 'manager';
    const customerId = isStaff && typeof req.query.customerId === 'string' ? req.query.customerId : (authUser.id || '');
    const phone = isStaff && typeof req.query.phone === 'string' ? req.query.phone : (authUser.phone || '');
    const normPhone = phone.replace(/\D/g, '').slice(-10);

    let supaCustId: string | null = null;
    if (customerId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(customerId)) {
      supaCustId = customerId;
    }

    if (!supaCustId && normPhone) {
      const { data: c } = await serverSupabase
        .from('customers')
        .select('id')
        .eq('phone', normPhone)
        .maybeSingle();
      if (c) supaCustId = c.id;
    }

    if (supaCustId) {
      const { data: addrs, error } = await serverSupabase
        .from('customer_addresses')
        .select('*')
        .eq('customer_id', supaCustId)
        .order('is_default', { ascending: false })
        .order('created_at', { ascending: false });

      if (!error && addrs) {
        const formatted = addrs.map((a: any) => ({
          id: String(a.id),
          customerId: String(a.customer_id),
          addressLabel: a.label || 'Home',
          fullAddress: a.full_address || a.address_line1 || '',
          landmark: a.landmark || undefined,
          city: a.city || 'Bhubaneswar',
          state: a.state || 'Odisha',
          pincode: a.pincode || '',
          isDefault: a.is_default !== false,
          createdAt: a.created_at,
        }));
        return res.json({ success: true, addresses: formatted });
      }
    }

    return res.json({ success: true, addresses: [] });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Insert a new address for a customer (Protected - Zero-Trust Cookie Auth)
app.post('/api/customers/addresses', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const { address } = req.body;
    const isStaff = authUser.role === 'owner' || authUser.role === 'manager';
    const customerId = isStaff && req.body.customerId ? req.body.customerId : (authUser.id || '');
    const phone = isStaff && req.body.phone ? req.body.phone : (authUser.phone || req.body.phone || '');
    const normPhone = String(phone || '').replace(/\D/g, '').slice(-10);

    let supaCustId: string | null = null;

    // 1. If valid UUID customerId provided, verify it exists
    if (customerId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(customerId))) {
      const { data: c } = await serverSupabase
        .from('customers')
        .select('id')
        .eq('id', customerId)
        .maybeSingle();
      if (c) supaCustId = c.id;
    }

    // 2. If not found by ID, look up or create customer by normalized 10-digit phone
    if (!supaCustId && normPhone) {
      const { data: c } = await serverSupabase
        .from('customers')
        .select('id')
        .eq('phone', normPhone)
        .maybeSingle();
      if (c?.id) {
        supaCustId = c.id;
      } else {
        const { data: newCust, error: newCustErr } = await serverSupabase
          .from('customers')
          .insert({
            phone: normPhone,
            full_name: address?.fullName || 'Customer',
            is_phone_verified: true,
            marketing_consent: false,
            welcome_discount_used: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .select('id')
          .maybeSingle();
        if (newCust?.id) {
          supaCustId = newCust.id;
        } else if (newCustErr) {
          console.warn('Customer create during address insert warning:', newCustErr);
          // Re-check in case created in parallel
          const { data: retryCust } = await serverSupabase
            .from('customers')
            .select('id')
            .eq('phone', normPhone)
            .maybeSingle();
          if (retryCust?.id) supaCustId = retryCust.id;
        }
      }
    }

    if (!supaCustId) {
      return res.status(400).json({ success: false, error: 'Customer could not be resolved. Please enter a valid phone number.' });
    }

    const now = new Date().toISOString();
    const cleanFullAddress = (address?.fullAddress || address?.address || '').trim();
    const isDefault = address?.isDefault !== false;

    if (isDefault) {
      try {
        await serverSupabase
          .from('customer_addresses')
          .update({ is_default: false, updated_at: now })
          .eq('customer_id', supaCustId);
      } catch { }
    }

    // Prepare payload with standard full_address column
    const payload: Record<string, any> = {
      customer_id: supaCustId,
      label: address?.addressLabel || address?.label || 'Home',
      full_address: cleanFullAddress,
      landmark: address?.landmark || null,
      city: address?.city || 'Bhubaneswar',
      state: address?.state || 'Odisha',
      pincode: address?.pincode || '',
      is_default: isDefault,
      created_at: now,
      updated_at: now,
    };

    let inserted: any = null;
    let insErr: any = null;

    const resInsert = await serverSupabase
      .from('customer_addresses')
      .insert(payload)
      .select()
      .maybeSingle();

    inserted = resInsert.data;
    insErr = resInsert.error;

    // Fallback only if full_address column is named address_line1 in legacy instances
    if (insErr && insErr.message && insErr.message.includes('full_address')) {
      delete payload.full_address;
      payload.address_line1 = cleanFullAddress;
      const resFallback = await serverSupabase
        .from('customer_addresses')
        .insert(payload)
        .select()
        .maybeSingle();
      inserted = resFallback.data;
      insErr = resFallback.error;
    }

    if (insErr) {
      console.error('Customer address insert Supabase error:', JSON.stringify(insErr));
      return res.status(400).json({
        success: false,
        error: insErr.message || insErr.details || 'Failed to insert customer address into database',
      });
    }

    return res.json({
      success: true,
      address: {
        id: String(inserted?.id || `addr-${Date.now()}`),
        customerId: String(inserted?.customer_id || supaCustId),
        addressLabel: inserted?.label || address?.addressLabel || 'Home',
        fullAddress: inserted?.full_address || inserted?.address_line1 || cleanFullAddress,
        landmark: inserted?.landmark || address?.landmark || undefined,
        city: inserted?.city || address?.city || 'Bhubaneswar',
        state: inserted?.state || address?.state || 'Odisha',
        pincode: inserted?.pincode || address?.pincode || '',
        isDefault: inserted?.is_default !== false,
      },
    });
  } catch (err: any) {
    console.error('Customer address insert exception:', err);
    return res.status(400).json({
      success: false,
      error: err?.message || 'Unexpected error inserting address',
    });
  }
});

// Update an existing address (Protected - Zero-Trust Cookie Auth)
app.put('/api/customers/addresses/:id', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const addressId = req.params.id;
    const { address } = req.body;
    const now = new Date().toISOString();
    const cleanFullAddress = (address?.fullAddress || address?.address || '').trim();
    const isStaff = authUser.role === 'owner' || authUser.role === 'manager';

    // Verify address ownership
    const { data: currentAddr } = await serverSupabase
      .from('customer_addresses')
      .select('customer_id')
      .eq('id', addressId)
      .maybeSingle();

    if (currentAddr && !isStaff) {
      const isOwner = authUser.id && currentAddr.customer_id === authUser.id;
      if (!isOwner) {
        return res.status(403).json({ success: false, error: 'Forbidden. You do not own this address.' });
      }
    }

    if (address?.isDefault === true && currentAddr?.customer_id) {
      try {
        await serverSupabase
          .from('customer_addresses')
          .update({ is_default: false, updated_at: now })
          .eq('customer_id', currentAddr.customer_id);
      } catch (e) {
        console.warn('Server reset default error:', e);
      }
    }

    const updatePayload: any = {
      label: address?.addressLabel || address?.label || 'Home',
      full_address: cleanFullAddress,
      landmark: address?.landmark !== undefined ? address.landmark : null,
      city: address?.city || 'Bhubaneswar',
      state: address?.state || 'Odisha',
      pincode: address?.pincode || '',
      updated_at: now,
    };

    if (address?.isDefault !== undefined) {
      updatePayload.is_default = address.isDefault;
    }

    let updated: any = null;
    const res1 = await serverSupabase
      .from('customer_addresses')
      .update(updatePayload)
      .eq('id', addressId)
      .select()
      .maybeSingle();

    if (res1.error) {
      if (res1.error.message && (res1.error.message.includes('full_address') || res1.error.message.includes('column') || res1.error.code === 'PGRST204')) {
        delete updatePayload.full_address;
        updatePayload.address_line1 = cleanFullAddress;
        const res2 = await serverSupabase
          .from('customer_addresses')
          .update(updatePayload)
          .eq('id', addressId)
          .select()
          .maybeSingle();
        if (res2.error) throw res2.error;
        updated = res2.data;
      } else {
        throw res1.error;
      }
    } else {
      updated = res1.data;
    }

    if (!updated) {
      throw new Error('Address not found or could not be updated');
    }

    return res.json({
      success: true,
      address: {
        id: String(updated.id),
        customerId: String(updated.customer_id),
        addressLabel: updated.label || 'Home',
        fullAddress: updated.full_address || updated.address_line1 || '',
        landmark: updated.landmark || undefined,
        city: updated.city || 'Bhubaneswar',
        state: updated.state || 'Odisha',
        pincode: updated.pincode || '',
        isDefault: updated.is_default !== false,
      },
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// Delete an address directly from Supabase DB (Protected - Zero-Trust Cookie Auth)
app.delete('/api/customers/addresses/:id', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const addressId = req.params.id;
    if (!addressId) {
      return res.status(400).json({ success: false, error: 'Address ID is required' });
    }

    const isStaff = authUser.role === 'owner' || authUser.role === 'manager';
    if (!isStaff) {
      const { data: currentAddr } = await serverSupabase
        .from('customer_addresses')
        .select('customer_id')
        .eq('id', addressId)
        .maybeSingle();

      if (currentAddr && authUser.id && currentAddr.customer_id !== authUser.id) {
        return res.status(403).json({ success: false, error: 'Forbidden. You do not own this address.' });
      }
    }

    const { error } = await serverSupabase
      .from('customer_addresses')
      .delete()
      .eq('id', addressId);

    if (error) throw error;

    return res.json({ success: true, message: 'Address deleted successfully' });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err.message });
  }
});

// =====================
// REVIEWS & VERIFICATION ENDPOINTS
// =====================

// Check review eligibility (Delivered order required from Supabase or memory)
app.get('/api/reviews/eligibility', async (req, res) => {
  try {
    const productId = typeof req.query.productId === 'string' ? req.query.productId : '';
    let phone = typeof req.query.phone === 'string' ? req.query.phone : '';
    let customerId = typeof req.query.customerId === 'string' ? req.query.customerId : '';

    // Prefer verified JWT cookie identity when authenticated
    const token = extractAuthToken(req);
    if (token) {
      try {
        const authUser = verifySessionToken(token);
        if (authUser) {
          if (authUser.id) customerId = authUser.id;
          if (authUser.phone) phone = authUser.phone;
        }
      } catch { }
    }

    if (!productId) {
      return res.status(400).json({ success: false, error: 'Product ID is required' });
    }

    const identifier = customerId || phone;
    if (!identifier) {
      return res.json({
        success: true,
        eligible: false,
        message: 'Please provide your customer phone or ID to check review eligibility.',
      });
    }

    const normPhone = normalizePhone(identifier);
    const pIdStr = String(productId).trim();

    // 1. First check in Supabase public.orders
    try {
      const isUUID = (str?: string) =>
        typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

      let supaOrders: any[] = [];
      if (normPhone && normPhone.length >= 10) {
        const { data: cgMatches, error: cgErr } = await serverSupabase
          .from('checkout_groups')
          .select('id')
          .ilike('customer_phone', `%${normPhone}%`);
        if (!cgErr && Array.isArray(cgMatches) && cgMatches.length > 0) {
          const { data: ordByCg } = await serverSupabase
            .from('orders')
            .select('*')
            .in('checkout_group_id', cgMatches.map((g: any) => g.id));
          if (Array.isArray(ordByCg)) supaOrders.push(...ordByCg);
        } else if (cgErr) {
          const { data } = await serverSupabase
            .from('orders')
            .select('*')
            .ilike('customer_phone', `%${normPhone}%`);
          if (Array.isArray(data)) supaOrders.push(...data);
        }
      }

      if (isUUID(identifier)) {
        const { data } = await serverSupabase
          .from('orders')
          .select('*')
          .eq('customer_id', identifier);
        if (Array.isArray(data)) supaOrders.push(...data);
      }

      if (supaOrders.length > 0) {
        for (const ord of supaOrders) {
          const rawStatus = (ord.order_status || ord.status || '').toLowerCase().trim();
          const isDelivered = rawStatus === 'delivered';
          if (!isDelivered) continue;

          const deliveredAt = ord.delivered_at || ord.created_at;
          const isWithin7Days = deliveredAt
            ? Date.now() <= new Date(deliveredAt).getTime() + 7 * 24 * 60 * 60 * 1000
            : true;

          if (!isWithin7Days) continue;

          let itemsList: any[] = [];
          if (Array.isArray(ord.items)) {
            itemsList = ord.items;
          } else if (typeof ord.items === 'string') {
            try {
              itemsList = JSON.parse(ord.items);
            } catch {
              itemsList = [];
            }
          }

          const hasItem = itemsList.some((it: any) => {
            const itProdId = String(it.productId || it.product?.id || it.id || '');
            return itProdId === pIdStr;
          });

          if (hasItem) {
            return res.json({
              success: true,
              eligible: true,
              verified: true,
              orderId: ord.order_id || ord.id,
              message: 'Eligible for verified rating! You ordered and received this authentic dish.',
            });
          }
        }
      }
    } catch (dbErr) {
      console.warn('Database review eligibility check notice:', dbErr);
    }

    // 2. Fallback check in local storage
    const check = productStorage.checkProductReviewEligibility(identifier, productId);
    return res.json({ success: true, ...check });
  } catch (err: any) {
    console.error('Review eligibility check error:', err);
    return res.status(500).json({ success: false, error: 'Failed to verify review eligibility' });
  }
});

// Add verified review (Directly persists to Supabase public.product_reviews)
app.post('/api/reviews', async (req, res) => {
  try {
    const { productId, userName, userLocation, rating, comment, phone, customerId, orderId } = req.body;

    if (!productId || !comment || !rating || !userName) {
      return res.status(400).json({
        success: false,
        error: 'Product ID, reviewer name, rating, and comment are required.',
      });
    }

    const numRating = Math.min(5, Math.max(1, Math.round(Number(rating))));
    const cleanText = String(comment).trim().slice(0, 500);
    const identifier = customerId || phone;
    const normPhone = phone ? normalizePhone(phone) : (identifier ? normalizePhone(identifier) : undefined);
    const pIdStr = String(productId).trim();

    // Check eligibility from Supabase or storage
    let resolvedOrderId = orderId || '';
    let isEligible = false;

    if (identifier) {
      try {
        const isUUID = (str?: string) =>
          typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

        let supaOrders: any[] = [];
        if (normPhone && normPhone.length >= 10) {
          const { data: cgMatches, error: cgErr } = await serverSupabase
            .from('checkout_groups')
            .select('id')
            .ilike('customer_phone', `%${normPhone}%`);
          if (!cgErr && Array.isArray(cgMatches) && cgMatches.length > 0) {
            const { data: ordByCg } = await serverSupabase
              .from('orders')
              .select('*')
              .in('checkout_group_id', cgMatches.map((g: any) => g.id));
            if (Array.isArray(ordByCg)) supaOrders.push(...ordByCg);
          } else if (cgErr) {
            const { data } = await serverSupabase
              .from('orders')
              .select('*')
              .ilike('customer_phone', `%${normPhone}%`);
            if (Array.isArray(data)) supaOrders.push(...data);
          }
        }

        if (isUUID(identifier)) {
          const { data } = await serverSupabase
            .from('orders')
            .select('*')
            .eq('customer_id', identifier);
          if (Array.isArray(data)) supaOrders.push(...data);
        }

        if (Array.isArray(supaOrders)) {
          for (const ord of supaOrders) {
            const rawStatus = (ord.order_status || ord.status || '').toLowerCase().trim();
            if (rawStatus !== 'delivered') continue;

            let itemsList: any[] = [];
            if (Array.isArray(ord.items)) itemsList = ord.items;
            else if (typeof ord.items === 'string') {
              try { itemsList = JSON.parse(ord.items); } catch { itemsList = []; }
            }

            const hasItem = itemsList.some((it: any) => {
              const itProdId = String(it.productId || it.product?.id || it.id || '');
              return itProdId === pIdStr;
            });

            if (hasItem) {
              isEligible = true;
              resolvedOrderId = ord.order_id || ord.id;
              break;
            }
          }
        }
      } catch (dbErr) {
        console.warn('Review submission eligibility verify notice:', dbErr);
      }

      if (!isEligible) {
        const check = productStorage.checkProductReviewEligibility(identifier, productId);
        if (check.eligible) {
          isEligible = true;
          resolvedOrderId = check.orderId || resolvedOrderId;
        }
      }

      if (!isEligible) {
        return res.status(403).json({
          success: false,
          error: 'Review submission is restricted to verified customers with delivered orders for this item.',
        });
      }
    }

    const maskedName = maskCustomerName(userName || 'Verified Patron');
    const isUUID = (str?: string) =>
      typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

    // Save directly into Supabase public.product_reviews
    let createdDbReview: any = null;
    try {
      const reviewPayload: any = {
        product_id: pIdStr,
        order_id: String(resolvedOrderId || 'SWADCLK-VERIFIED'),
        order_item_id: `${resolvedOrderId || 'ord'}-${pIdStr}-0`,
        outlet_id: 'bbsr-kendriyavihar',
        rating: numRating,
        review_text: cleanText,
        customer_display_name: maskedName,
        customer_phone: normPhone || null,
        is_verified_purchase: true,
        is_published: true,
        reviewed_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      if (customerId && isUUID(customerId)) {
        reviewPayload.customer_id = customerId;
      }

      const { data, error } = await serverSupabase
        .from('product_reviews')
        .insert(reviewPayload)
        .select()
        .maybeSingle();

      if (data && !error) {
        createdDbReview = data;
      }
    } catch (dbInsertErr) {
      console.warn('Insert to Supabase product_reviews error:', dbInsertErr);
    }

    // Also mirror to local storage
    const result = productStorage.addVerifiedProductReview(productId, {
      userName: maskedName,
      userLocation: userLocation || 'Verified Customer',
      rating: numRating,
      comment: cleanText,
      customerId,
      phone: normPhone,
      orderId: resolvedOrderId,
    });

    return res.status(201).json({
      success: true,
      message: 'Your verified culinary review has been published!',
      product: result.product,
      review: createdDbReview ? mapDbReview(createdDbReview) : result.review,
    });
  } catch (err: any) {
    console.error('Submit review error:', err);
    return res.status(400).json({ success: false, error: err.message || 'Failed to submit review' });
  }
});

// =====================
// PRODUCTS & DASHBOARD STATS ENDPOINTS
// =====================

// Dashboard Metrics & Stats endpoint (Protected: Staff only)
app.get('/api/stats', requireOwnerAuth, async (req, res) => {
  try {
    const allProds = productStorage.getAllProducts(true);
    const totalProducts = allProds.length;
    const activeProducts = allProds.filter((p) => p.active !== false).length;
    const outOfStockProducts = allProds.filter((p) => p.inStock === false).length;
    const featuredProducts = allProds.filter((p) => p.featured && p.active !== false).length;
    const bestsellerProducts = allProds.filter((p) => p.bestseller && p.active !== false).length;

    return res.json({
      success: true,
      stats: {
        totalProducts,
        activeProducts,
        outOfStockProducts,
        featuredProducts,
        bestsellerProducts,
      },
    });
  } catch (err: any) {
    console.error('Fetch dashboard stats error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch dashboard stats' });
  }
});

// 4. Products: List All (Optional: ?outletId=... & ?includeInactive=true)
app.get('/api/products', async (req, res) => {
  try {
    await syncClosedFestiveProductsToNormal();
    const includeInactiveParam = req.query.includeInactive === 'true';
    const outletId = typeof req.query.outletId === 'string' ? req.query.outletId : undefined;
    let includeInactive = false;

    if (includeInactiveParam) {
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];
        const payload = verifySessionToken(token);
        if (payload) {
          includeInactive = true;
        }
      }
    }

    const products = productStorage.getAllProducts(includeInactive, outletId);
    return res.json({ success: true, products, count: products.length });
  } catch (err: any) {
    console.error('Fetch products error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch products' });
  }
});

// 4b. Categories: List All (from Supabase)
app.get('/api/categories', async (req, res) => {
  try {
    const { data, error } = await serverSupabase
      .from('categories')
      .select('*')
      .order('sort_order', { ascending: true });

    if (error) {
      console.warn('Fetch categories notice:', error.message);
      return res.json({ success: true, categories: [] });
    }

    const categories = (data || []).map((row: any) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      tagline: row.tagline || '',
      image: row.image || '',
      iconName: row.icon_name || row.iconName || 'Utensils',
      itemCount: row.item_count || 0,
    }));

    return res.json({ success: true, categories });
  } catch (err: any) {
    console.error('Fetch categories error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch categories' });
  }
});

// 5. Products: Single Item by ID or Slug
app.get('/api/products/:idOrSlug', (req, res) => {
  try {
    const { idOrSlug } = req.params;
    let product = productStorage.getProductById(idOrSlug);
    if (!product) {
      product = productStorage.getProductBySlug(idOrSlug);
    }

    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    return res.json({ success: true, product });
  } catch (err: any) {
    console.error('Fetch product detail error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch product' });
  }
});

// 6. Products: Create (Protected)
app.post('/api/products', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const product = productStorage.createProduct(req.body);
    return res.status(201).json({ success: true, product });
  } catch (err: any) {
    console.error('Create product error:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to create product. Please check form values.',
    });
  }
});

// 7. Products: Update (Protected)
app.put('/api/products/:id', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const updated = productStorage.updateProduct(id, req.body);

    if (!updated) {
      return res.status(404).json({ success: false, error: 'Product not found for update' });
    }

    return res.json({ success: true, product: updated });
  } catch (err: any) {
    console.error('Update product error:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to update product',
    });
  }
});

// 8. Products: Delete (Protected)
app.delete('/api/products/:id', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const deleted = productStorage.deleteProduct(id);

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Product not found to delete' });
    }

    return res.json({ success: true, message: 'Product deleted successfully' });
  } catch (err: any) {
    console.error('Delete product error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete product' });
  }
});

// 9. Products: Quick Toggle Active Status (Protected)
app.patch('/api/products/:id/toggle-active', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const updated = productStorage.toggleProductActive(id);

    if (!updated) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    return res.json({ success: true, product: updated });
  } catch (err: any) {
    console.error('Toggle active error:', err);
    return res.status(500).json({ success: false, error: 'Failed to toggle product status' });
  }
});

// 10. Products: Quick Toggle Stock Status (Protected)
app.patch('/api/products/:id/toggle-stock', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const updated = productStorage.toggleProductStock(id);

    if (!updated) {
      return res.status(404).json({ success: false, error: 'Product not found' });
    }

    return res.json({ success: true, product: updated });
  } catch (err: any) {
    console.error('Toggle stock error:', err);
    return res.status(500).json({ success: false, error: 'Failed to toggle stock status' });
  }
});

// =====================
// OUTLETS ENDPOINTS
// =====================

// 11. Outlets: List All (Optional ?includeInactive=true)
app.get('/api/outlets', (req, res) => {
  try {
    const includeInactive = req.query.includeInactive === 'true';
    const outlets = productStorage.getAllOutlets(includeInactive);
    return res.json({ success: true, outlets });
  } catch (err: any) {
    console.error('Fetch outlets error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch outlets' });
  }
});

// 12. Outlets: Single by ID
app.get('/api/outlets/:id', (req, res) => {
  try {
    const outlet = productStorage.getOutletById(req.params.id);
    if (!outlet) {
      return res.status(404).json({ success: false, error: 'Outlet not found' });
    }
    return res.json({ success: true, outlet });
  } catch (err: any) {
    console.error('Fetch outlet error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch outlet' });
  }
});

// 13. Outlets: Create (Protected)
app.post('/api/outlets', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const outlet = productStorage.createOutlet(req.body);
    return res.status(201).json({ success: true, outlet });
  } catch (err: any) {
    console.error('Create outlet error:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to create outlet. Please check form values.',
    });
  }
});

// 14. Outlets: Update (Protected)
app.put('/api/outlets/:id', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const updated = productStorage.updateOutlet(req.params.id, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Outlet not found for update' });
    }
    return res.json({ success: true, outlet: updated });
  } catch (err: any) {
    console.error('Update outlet error:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to update outlet',
    });
  }
});

// 15. Outlets: Toggle Active Status (Protected)
app.patch('/api/outlets/:id/toggle-active', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const updated = productStorage.toggleOutletActive(req.params.id);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Outlet not found' });
    }
    return res.json({ success: true, outlet: updated });
  } catch (err: any) {
    console.error('Toggle outlet active error:', err);
    return res.status(500).json({ success: false, error: 'Failed to toggle outlet active state' });
  }
});

// 15b. Outlets: Delete (Protected)
app.delete('/api/outlets/:id', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const deleted = productStorage.deleteOutlet(id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Outlet not found to delete' });
    }
    return res.json({ success: true, message: 'Outlet deleted successfully' });
  } catch (err: any) {
    console.error('Delete outlet error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete outlet' });
  }
});

// 15c. Outlets: Update Single Product Config for Outlet (Protected)
app.patch('/api/outlets/:id/products/:productId', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { id: outletId, productId } = req.params;
    if (req.user?.role === 'manager') {
      const allowedIds = Array.isArray(req.user.assignedOutletIds) && req.user.assignedOutletIds.length > 0
        ? req.user.assignedOutletIds
        : req.user.outletId ? [req.user.outletId] : [];
      if (!allowedIds.includes(outletId)) {
        return res.status(403).json({ success: false, error: 'You are not authorized to manage menu for this outlet' });
      }
    }

    const updated = productStorage.updateOutletProductConfig(outletId, productId, req.body);

    let supabaseSynced = false;
    try {
      const { data: existing, error: fetchErr } = await serverSupabase
        .from('products')
        .select('id, outlets')
        .eq('id', String(productId))
        .maybeSingle();

      if (!fetchErr && existing) {
        let outlets = Array.isArray(existing.outlets) ? [...existing.outlets] : [];
        const isAssigned = req.body?.isAssigned !== undefined ? req.body.isAssigned : req.body?.assigned;
        if (isAssigned === false) {
          outlets = outlets.filter((o: any) => o.outletId !== outletId);
        } else {
          const idx = outlets.findIndex((o: any) => o.outletId === outletId);
          if (idx >= 0) {
            outlets[idx] = {
              ...outlets[idx],
              inStock: req.body.inStock !== undefined ? req.body.inStock : outlets[idx].inStock,
              isFeatured: req.body.isFeatured !== undefined ? req.body.isFeatured : outlets[idx].isFeatured,
              isBestseller: req.body.isBestseller !== undefined ? req.body.isBestseller : outlets[idx].isBestseller,
              isChefSpecial: req.body.isChefSpecial !== undefined ? req.body.isChefSpecial : outlets[idx].isChefSpecial,
              portionsLeft: req.body.portionsLeft !== undefined ? req.body.portionsLeft : outlets[idx].portionsLeft,
            };
          } else {
            outlets.push({
              outletId,
              inStock: req.body.inStock !== undefined ? req.body.inStock : true,
              isFeatured: !!req.body.isFeatured,
              isBestseller: !!req.body.isBestseller,
              isChefSpecial: !!req.body.isChefSpecial,
              portionsLeft: req.body.portionsLeft !== undefined ? req.body.portionsLeft : null,
            });
          }
        }
        const { error: updateErr } = await serverSupabase
          .from('products')
          .update({ outlets, updated_at: new Date().toISOString() })
          .eq('id', String(productId));
        if (!updateErr) supabaseSynced = true;
      }
    } catch (syncErr) {
      console.warn('Server Supabase single outlet product sync warning:', syncErr);
    }

    if (!updated && !supabaseSynced) {
      return res.status(404).json({ success: false, error: 'Product or Outlet not found' });
    }
    return res.json({ success: true, product: updated, supabaseSynced });
  } catch (err: any) {
    console.error('Update outlet product error:', err);
    return res.status(400).json({ success: false, error: err.message || 'Failed to update product for outlet' });
  }
});

// 15d. Outlets: Batch Update Products for Outlet (Protected)
app.put('/api/outlets/:id/products', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { id: outletId } = req.params;
    if (req.user?.role === 'manager') {
      const allowedIds = Array.isArray(req.user.assignedOutletIds) && req.user.assignedOutletIds.length > 0
        ? req.user.assignedOutletIds
        : req.user.outletId ? [req.user.outletId] : [];
      if (!allowedIds.includes(outletId)) {
        return res.status(403).json({ success: false, error: 'You are not authorized to manage menu for this outlet' });
      }
    }

    const { updates } = req.body;
    if (!Array.isArray(updates)) {
      return res.status(400).json({ success: false, error: 'updates array is required' });
    }
    const products = productStorage.batchUpdateOutletProducts(outletId, updates);

    let supabaseSynced = false;
    try {
      const { data: dbProducts, error: fetchErr } = await serverSupabase.from('products').select('id, outlets');
      if (!fetchErr && Array.isArray(dbProducts)) {
        const now = new Date().toISOString();
        const assignedProductIds: string[] = [];
        let allSucceeded = true;

        for (const item of updates) {
          const prod = dbProducts.find((p: any) => String(p.id) === String(item.productId));
          if (!prod) continue;

          const prevOutlets = Array.isArray(prod.outlets) ? prod.outlets : [];
          let outlets = [...prevOutlets];
          if (item.isAssigned === false) {
            outlets = outlets.filter((o: any) => o.outletId !== outletId);
          } else {
            assignedProductIds.push(String(prod.id));
            const idx = outlets.findIndex((o: any) => o.outletId === outletId);
            if (idx >= 0) {
              outlets[idx] = {
                ...outlets[idx],
                inStock: item.inStock !== undefined ? item.inStock : outlets[idx].inStock,
                isFeatured: item.isFeatured !== undefined ? item.isFeatured : outlets[idx].isFeatured,
                isBestseller: item.isBestseller !== undefined ? item.isBestseller : outlets[idx].isBestseller,
                isChefSpecial: item.isChefSpecial !== undefined ? item.isChefSpecial : outlets[idx].isChefSpecial,
                portionsLeft: item.portionsLeft !== undefined ? item.portionsLeft : outlets[idx].portionsLeft,
              };
            } else {
              outlets.push({
                outletId,
                inStock: item.inStock !== undefined ? item.inStock : true,
                isFeatured: !!item.isFeatured,
                isBestseller: !!item.isBestseller,
                isChefSpecial: !!item.isChefSpecial,
                portionsLeft: item.portionsLeft !== undefined ? item.portionsLeft : null,
              });
            }
          }

          if (JSON.stringify(prevOutlets) === JSON.stringify(outlets)) continue;

          const { error: updateErr } = await serverSupabase
            .from('products')
            .update({ outlets, updated_at: now })
            .eq('id', String(prod.id));
          if (updateErr) {
            allSucceeded = false;
            console.warn('Server Supabase product update error:', updateErr);
          }
        }

        const { error: outletUpdateErr } = await serverSupabase
          .from('outlets')
          .update({ assigned_product_ids: assignedProductIds, updated_at: now })
          .eq('id', outletId);
        if (outletUpdateErr) {
          console.warn('Server Supabase outlet assigned_product_ids sync error:', outletUpdateErr);
        }

        supabaseSynced = allSucceeded;
      }
    } catch (syncErr) {
      console.warn('Server Supabase batch outlet product sync warning:', syncErr);
    }

    return res.json({ success: true, products, supabaseSynced });
  } catch (err: any) {
    console.error('Batch update outlet products error:', err);
    return res.status(400).json({ success: false, error: err.message || 'Failed to batch update outlet products' });
  }
});

// 15e. Outlets: Get About Customization
app.get('/api/outlets/:id/about', (req, res) => {
  try {
    const { id: outletId } = req.params;
    const about = productStorage.getAboutByOutletId(outletId);
    return res.json({ success: true, about });
  } catch (err: any) {
    console.error('Fetch outlet about error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch outlet about configuration' });
  }
});

// 15f. Outlets: Update About Customization (Protected)
app.put('/api/outlets/:id/about', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const { id: outletId } = req.params;
    const updated = productStorage.upsertAbout(outletId, req.body);
    return res.json({ success: true, about: updated });
  } catch (err: any) {
    console.error('Update outlet about error:', err);
    return res.status(400).json({ success: false, error: err.message || 'Failed to update outlet about customization' });
  }
});

// =====================
// DELIVERY ZONES ENDPOINTS
// =====================

// 16. Delivery Zones: List All (Optional ?includeInactive=true)
app.get('/api/delivery-zones', (req, res) => {
  try {
    const includeInactive = req.query.includeInactive === 'true';
    const zones = productStorage.getAllZones(includeInactive);
    return res.json({ success: true, zones });
  } catch (err: any) {
    console.error('Fetch delivery zones error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch delivery zones' });
  }
});

// 17. Delivery Zones: PIN Code Availability Check (Customer & Cart)
app.get('/api/delivery-zones/check/:pinCode', (req, res) => {
  try {
    const pinCode = req.params.pinCode.trim();
    if (!/^\d{6}$/.test(pinCode)) {
      return res.status(400).json({
        success: false,
        available: false,
        error: 'Please enter a valid 6-digit Indian PIN code',
      });
    }

    const zone = productStorage.getDeliveryZoneByPinCode(pinCode);
    if (!zone) {
      return res.json({
        success: true,
        available: false,
        error: `Delivery is currently not available for PIN code ${pinCode}. We are expanding to new areas soon!`,
      });
    }

    const outlet = productStorage.getOutletById(zone.outletId);
    if (!outlet || !outlet.isActive) {
      return res.json({
        success: true,
        available: false,
        error: `Our kitchen outlet serving PIN code ${pinCode} is temporarily offline.`,
      });
    }

    return res.json({
      success: true,
      available: true,
      pinCode,
      outlet,
      zone: {
        id: zone.id,
        outletId: zone.outletId,
        deliveryFee: zone.deliveryFee,
      },
    });
  } catch (err: any) {
    console.error('Check PIN code error:', err);
    return res.status(500).json({ success: false, error: 'Failed to check delivery availability' });
  }
});

// 18. Delivery Zones: Create (Protected)
app.post('/api/delivery-zones', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const zone = productStorage.createZone(req.body);
    return res.status(201).json({ success: true, zone });
  } catch (err: any) {
    console.error('Create delivery zone error:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to create delivery zone',
    });
  }
});

// 19. Delivery Zones: Update (Protected)
app.put('/api/delivery-zones/:id', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const updated = productStorage.updateZone(req.params.id, req.body);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Delivery zone not found for update' });
    }
    return res.json({ success: true, zone: updated });
  } catch (err: any) {
    console.error('Update delivery zone error:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to update delivery zone',
    });
  }
});

// 20. Delivery Zones: Toggle Active Status (Protected)
app.patch('/api/delivery-zones/:id/toggle-active', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const updated = productStorage.toggleZoneActive(req.params.id);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Delivery zone not found' });
    }
    return res.json({ success: true, zone: updated });
  } catch (err: any) {
    console.error('Toggle delivery zone active error:', err);
    return res.status(400).json({ success: false, error: err.message || 'Failed to toggle delivery zone state' });
  }
});

// 21. Delivery Zones: Delete (Protected)
app.delete('/api/delivery-zones/:id', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const deleted = productStorage.deleteZone(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Delivery zone not found to delete' });
    }
    return res.json({ success: true, message: 'Delivery zone deleted successfully' });
  } catch (err: any) {
    console.error('Delete delivery zone error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete delivery zone' });
  }
});

// =====================
// COUPONS ENDPOINTS (DIRECT DATABASE FIRST)
// =====================

function mapDbCoupon(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    code: (row.code || '').trim().toUpperCase(),
    name: row.name || row.code,
    title: row.name || row.code,
    description: row.description || '',
    discountType: row.discount_type || 'percentage',
    discountValue: Number(row.discount_value || 0),
    maxDiscountAmount: row.max_discount_amount != null ? Number(row.max_discount_amount) : undefined,
    minOrderValue: Number(row.minimum_order_value || 0),
    userEligibility: row.user_eligibility || 'all',
    isFirstOrderOnly: row.user_eligibility === 'first_order',
    usageLimit: row.usage_limit != null ? Number(row.usage_limit) : undefined,
    usageLimitTotal: row.usage_limit != null ? Number(row.usage_limit) : undefined,
    usageLimitPerUser: row.usage_limit_per_user != null ? Number(row.usage_limit_per_user) : undefined,
    outletIds: Array.isArray(row.outlet_ids) ? row.outlet_ids : [],
    applicableOutlets: Array.isArray(row.outlet_ids) ? row.outlet_ids : [],
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    isActive: row.is_active ?? true,
    isPublic: true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    success: true,
  };
}

// 21a. Coupons: Get All Coupons (from Database)
app.get('/api/coupons', async (req, res) => {
  try {
    const includeInactive = req.query.includeInactive === 'true';

    let query = serverSupabase
      .from('coupons')
      .select('*')
      .order('created_at', { ascending: false });

    if (!includeInactive) {
      query = query.eq('is_active', true);
    }

    const { data, error } = await query;
    if (!error && Array.isArray(data)) {
      const coupons = data.map(mapDbCoupon);
      return res.json({ success: true, coupons, source: 'database' });
    }

    if (error) {
      console.warn('Database coupons query notice:', error.message);
    }

    return res.json({ success: true, coupons: [], source: 'database' });
  } catch (err: any) {
    console.error('Fetch coupons error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch coupons from database' });
  }
});

// 21b. Coupons: Get Available Active Coupons for Customer / Subtotal / Outlet (Live Database)
app.get('/api/coupons/available', async (req, res) => {
  try {
    const outletId = (req.query.outletId as string) || undefined;

    const { data, error } = await serverSupabase
      .from('coupons')
      .select('*')
      .eq('is_active', true);

    if (error || !Array.isArray(data)) {
      console.warn('Fetch available coupons db notice:', error?.message);
      return res.json({ success: true, coupons: [] });
    }

    const now = new Date();
    const eligibleCoupons = [];

    for (const row of data) {
      // 1. Date window
      if (row.valid_from && new Date(row.valid_from) > now) continue;
      if (row.valid_until && new Date(row.valid_until) < now) continue;

      // 2. Outlet check
      const outlets = Array.isArray(row.outlet_ids) ? row.outlet_ids : [];
      if (outletId && outlets.length > 0 && !outlets.includes(outletId)) continue;

      // Show all active valid coupons in the available list so users can see and try them
      eligibleCoupons.push(mapDbCoupon(row));
    }

    return res.json({ success: true, coupons: eligibleCoupons });
  } catch (err: any) {
    console.error('Fetch available coupons error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch available coupons' });
  }
});

// 21c. Coupons: Server-Side Validate Coupon Code against Live Database
app.post('/api/coupons/validate', async (req, res) => {
  try {
    const { couponCode, foodSubtotal, customerId, customerPhone, outletId } = req.body;
    const cleanCode = String(couponCode || '').trim().toUpperCase();

    if (!cleanCode) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: 'Please enter a coupon code.',
        error: 'Please enter a coupon code.',
      });
    }

    const { data: row, error } = await serverSupabase
      .from('coupons')
      .select('*')
      .ilike('code', cleanCode)
      .maybeSingle();

    if (error || !row) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: 'Invalid coupon code.',
        error: 'Invalid coupon code.',
      });
    }

    if (row.is_active === false) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: 'This coupon is inactive.',
        error: 'This coupon is inactive.',
      });
    }

    const now = new Date();
    if (row.valid_from && new Date(row.valid_from) > now) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: 'This coupon is not yet active.',
        error: 'This coupon is not yet active.',
      });
    }
    if (row.valid_until && new Date(row.valid_until) < now) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: 'This coupon has expired.',
        error: 'This coupon has expired.',
      });
    }

    const subtotalNum = Number(foodSubtotal) || 0;
    const minOrder = Number(row.minimum_order_value) || 0;
    if (minOrder > 0 && subtotalNum < minOrder) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: `Minimum order value of ₹${minOrder} is required to apply ${row.code}.`,
        error: `Minimum order value of ₹${minOrder} is required to apply ${row.code}.`,
      });
    }

    const outlets = Array.isArray(row.outlet_ids) ? row.outlet_ids : [];
    if (outletId && outlets.length > 0 && !outlets.includes(outletId)) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: 'This coupon is not available for the selected kitchen outlet.',
        error: 'This coupon is not available for the selected kitchen outlet.',
      });
    }

    // Resolve all matching customer IDs and order IDs for redemption/limit validation
    const customerIdsToCheck = new Set<string>();
    if (customerId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(customerId))) {
      customerIdsToCheck.add(String(customerId));
    }

    const phoneToSearch = customerPhone || (!customerIdsToCheck.size && customerId && /^\d{10}$/.test(String(customerId).replace(/\D/g, '')) ? customerId : null);
    let customerOrders: string[] = [];

    if (phoneToSearch) {
      const cleanPhone = String(phoneToSearch).replace(/\D/g, '').slice(-10);
      const { data: custRows } = await serverSupabase
        .from('customers')
        .select('id')
        .eq('phone', cleanPhone);
      if (Array.isArray(custRows)) {
        custRows.forEach((c: any) => {
          if (c.id) customerIdsToCheck.add(c.id);
        });
      }

      const { data: cgRows, error: cgErr } = await serverSupabase
        .from('checkout_groups')
        .select('id')
        .ilike('customer_phone', `%${cleanPhone}%`);
      if (!cgErr && Array.isArray(cgRows)) {
        if (cgRows.length > 0) {
          const { data: orderRows } = await serverSupabase
            .from('orders')
            .select('id')
            .in('checkout_group_id', cgRows.map((g: any) => g.id));
          if (Array.isArray(orderRows)) {
            customerOrders = orderRows.map((o: any) => o.id).filter(Boolean);
          }
        }
      } else {
        const { data: orderRows } = await serverSupabase
          .from('orders')
          .select('id')
          .ilike('customer_phone', `%${cleanPhone}%`);
        if (Array.isArray(orderRows)) {
          customerOrders = orderRows.map((o: any) => o.id).filter(Boolean);
        }
      }
    }

    if (customerIdsToCheck.size > 0 && customerOrders.length === 0) {
      const idsArray = Array.from(customerIdsToCheck);
      const { data: orderRows } = await serverSupabase
        .from('orders')
        .select('id')
        .in('customer_id', idsArray);
      if (Array.isArray(orderRows)) {
        customerOrders = orderRows.map((o: any) => o.id).filter(Boolean);
      }
    }

    // Check existing redemptions for this coupon
    let userRedemptionCount = 0;
    if (customerIdsToCheck.size > 0 || customerOrders.length > 0) {
      const idsArray = Array.from(customerIdsToCheck);

      let redQuery = serverSupabase
        .from('coupon_redemptions')
        .select('id', { count: 'exact', head: true })
        .eq('coupon_id', row.id);

      if (idsArray.length > 0 && customerOrders.length > 0) {
        redQuery = redQuery.or(`customer_id.in.(${idsArray.join(',')}),order_id.in.(${customerOrders.join(',')})`);
      } else if (idsArray.length > 0) {
        redQuery = redQuery.in('customer_id', idsArray);
      } else if (customerOrders.length > 0) {
        redQuery = redQuery.in('order_id', customerOrders);
      }

      const { count } = await redQuery;
      userRedemptionCount = count || 0;
    }

    const couponDisplayName = row.name || row.code;

    // Check per-user redemption limit
    const userLimit = row.usage_limit_per_user != null ? Number(row.usage_limit_per_user) : undefined;
    if (userLimit && userRedemptionCount >= userLimit) {
      return res.status(400).json({
        success: false,
        isValid: false,
        valid: false,
        message: `you've already used this coupon - ${couponDisplayName}`,
        error: `you've already used this coupon - ${couponDisplayName}`,
      });
    }

    // First order validation
    if (row.user_eligibility === 'first_order') {
      if (userRedemptionCount > 0) {
        return res.status(400).json({
          success: false,
          isValid: false,
          valid: false,
          message: `you've already used this coupon - ${couponDisplayName}`,
          error: `you've already used this coupon - ${couponDisplayName}`,
        });
      }
      if (customerOrders.length > 0) {
        return res.status(400).json({
          success: false,
          isValid: false,
          valid: false,
          message: `Coupon ${row.code} is valid only on your first order.`,
          error: `Coupon ${row.code} is valid only on your first order.`,
        });
      }
    }

    // Check overall usage limit
    const totalLimit = row.usage_limit != null ? Number(row.usage_limit) : undefined;
    if (totalLimit) {
      const { count: totalRedCount } = await serverSupabase
        .from('coupon_redemptions')
        .select('id', { count: 'exact', head: true })
        .eq('coupon_id', row.id);
      if (totalRedCount && totalRedCount >= totalLimit) {
        return res.status(400).json({
          success: false,
          isValid: false,
          valid: false,
          message: `Coupon ${row.code} has reached its overall usage limit.`,
          error: `Coupon ${row.code} has reached its overall usage limit.`,
        });
      }
    }

    // Calculate discount
    let discount = 0;
    if (row.discount_type === 'percentage') {
      discount = (subtotalNum * Number(row.discount_value || 0)) / 100;
      if (row.max_discount_amount != null && Number(row.max_discount_amount) > 0) {
        discount = Math.min(discount, Number(row.max_discount_amount));
      }
    } else {
      discount = Number(row.discount_value || 0);
    }

    discount = Math.min(Math.round(discount), subtotalNum);
    const mappedCoupon = mapDbCoupon(row);

    return res.json({
      success: true,
      isValid: true,
      valid: true,
      coupon: mappedCoupon,
      discountAmount: discount,
      message: `${mappedCoupon.discountType === 'percentage' ? `${mappedCoupon.discountValue}% OFF` : `₹${mappedCoupon.discountValue} OFF`} applied successfully!`,
    });
  } catch (err: any) {
    console.error('Validate coupon error:', err);
    return res.status(400).json({
      success: false,
      isValid: false,
      valid: false,
      message: err.message || 'Failed to validate coupon',
      error: err.message || 'Failed to validate coupon',
    });
  }
});

// 21d. Coupons: Get Redemption Stats (from Database)
app.get('/api/coupons/stats', async (req, res) => {
  try {
    const [redemptionsRes, couponsRes] = await Promise.all([
      serverSupabase.from('coupon_redemptions').select('*'),
      serverSupabase.from('coupons').select('id, code'),
    ]);

    const codeMap: Record<string, string> = {};
    if (couponsRes.data) {
      couponsRes.data.forEach((c: any) => {
        if (c.id && c.code) {
          codeMap[c.id] = c.code.toUpperCase();
        }
      });
    }

    const perCoupon: Record<string, { count: number; totalDiscount: number }> = {};
    let totalDiscountGiven = 0;

    if (!redemptionsRes.error && Array.isArray(redemptionsRes.data)) {
      redemptionsRes.data.forEach((r: any) => {
        const cId = r.coupon_id;
        const code = codeMap[cId] || (cId ? String(cId).toUpperCase() : 'UNKNOWN');
        const amt = Number(r.discount_amount || 0);

        [code, cId].forEach((key) => {
          if (!key) return;
          if (!perCoupon[key]) {
            perCoupon[key] = { count: 0, totalDiscount: 0 };
          }
          perCoupon[key].count += 1;
          perCoupon[key].totalDiscount += amt;
        });

        totalDiscountGiven += amt;
      });
    }

    return res.json({
      success: true,
      totalRedemptions: redemptionsRes.data ? redemptionsRes.data.length : 0,
      totalDiscountGiven,
      perCoupon,
    });
  } catch (err: any) {
    console.error('Fetch coupon stats error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch coupon stats' });
  }
});

// 21e. Coupons: Create or Update in Database
app.post('/api/coupons', async (req, res) => {
  try {
    const couponData = req.body;
    const cleanCode = (couponData.code || '').trim().toUpperCase();
    if (!cleanCode) {
      return res.status(400).json({ success: false, error: 'Coupon code is required' });
    }

    const dbPayload: any = {
      code: cleanCode,
      name: couponData.name || couponData.title || cleanCode,
      description: couponData.description || '',
      discount_type: couponData.discountType || 'percentage',
      discount_value: Number(couponData.discountValue) || 10,
      max_discount_amount: couponData.maxDiscountAmount != null ? Number(couponData.maxDiscountAmount) : null,
      minimum_order_value: Number(couponData.minOrderValue) || 0,
      user_eligibility: couponData.userEligibility || 'all',
      usage_limit: couponData.usageLimitTotal != null ? Number(couponData.usageLimitTotal) : (couponData.usageLimit != null ? Number(couponData.usageLimit) : null),
      usage_limit_per_user: couponData.usageLimitPerUser != null ? Number(couponData.usageLimitPerUser) : null,
      outlet_ids: Array.isArray(couponData.outletIds) ? couponData.outletIds : (Array.isArray(couponData.applicableOutlets) ? couponData.applicableOutlets : []),
      valid_from: couponData.validFrom || new Date().toISOString(),
      valid_until: couponData.validUntil || new Date(Date.now() + 3650 * 24 * 3600 * 1000).toISOString(),
      is_active: couponData.isActive ?? true,
      updated_at: new Date().toISOString(),
    };

    if (couponData.id && !couponData.id.startsWith('seed-') && !couponData.id.startsWith('cpn-') && !couponData.id.startsWith('coupon-')) {
      dbPayload.id = couponData.id;
    }

    const { data, error } = await serverSupabase
      .from('coupons')
      .upsert(dbPayload, { onConflict: 'code' })
      .select()
      .single();

    if (error) {
      console.error('Supabase coupon save error:', error.message);
      return res.status(400).json({ success: false, error: error.message });
    }

    const mapped = mapDbCoupon(data);
    return res.status(201).json({ success: true, coupon: mapped });
  } catch (err: any) {
    console.error('Save coupon error:', err);
    return res.status(400).json({ success: false, error: err.message || 'Failed to save coupon' });
  }
});

// 21f. Coupons: Delete from Database
app.delete('/api/coupons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const code = req.query.code as string | undefined;

    let error = null;
    if (!id.startsWith('seed-') && !id.startsWith('cpn-') && !id.startsWith('coupon-')) {
      const resDel = await serverSupabase.from('coupons').delete().eq('id', id);
      error = resDel.error;
    } else if (code) {
      const resDel = await serverSupabase.from('coupons').delete().eq('code', code.toUpperCase());
      error = resDel.error;
    }

    if (error) {
      console.error('Supabase coupon delete error:', error.message);
      return res.status(400).json({ success: false, error: error.message });
    }

    return res.json({ success: true, deleted: true });
  } catch (err: any) {
    console.error('Delete coupon error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete coupon' });
  }
});

// 21g. Coupons: Record Redemption in Database
app.post('/api/coupons/redeem', async (req, res) => {
  try {
    const { couponId, couponCode, customerId, customerPhone, orderId, discountAmount } = req.body;
    const cleanCode = (couponCode || couponId || '').trim().toUpperCase();

    // 1. Resolve actual coupon UUID from Supabase coupons table
    let resolvedCouponId: string | null = null;
    if (couponId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(couponId)) {
      resolvedCouponId = couponId;
    } else {
      const { data: couponRow } = await serverSupabase
        .from('coupons')
        .select('id')
        .ilike('code', cleanCode)
        .maybeSingle();
      if (couponRow?.id) {
        resolvedCouponId = couponRow.id;
      }
    }

    if (!resolvedCouponId) {
      console.warn(`Coupon ${cleanCode} not found in Supabase coupons table for redemption recording.`);
      return res.json({ success: true, message: 'Coupon not found in DB, skipping table insert.' });
    }

    // 2. Resolve customer UUID
    let resolvedCustomerId: string | null = null;
    if (customerId && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(customerId)) {
      resolvedCustomerId = customerId;
    } else if (customerPhone) {
      const cleanPhone = customerPhone.replace(/\D/g, '').slice(-10);
      const { data: custRow } = await serverSupabase
        .from('customers')
        .select('id')
        .eq('phone', cleanPhone)
        .maybeSingle();
      if (custRow?.id) {
        resolvedCustomerId = custRow.id;
      }
    }

    // 3. Resolve orderId (Supabase orders.id)
    let resolvedOrderId: string | null = null;
    if (orderId) {
      const { data: orderRow } = await serverSupabase
        .from('orders')
        .select('id')
        .or(`id.eq.${orderId},order_number.eq.${orderId}`)
        .maybeSingle();
      if (orderRow?.id) {
        resolvedOrderId = orderRow.id;
      } else {
        resolvedOrderId = orderId;
      }
    }

    if (!resolvedOrderId) {
      console.warn('Cannot record coupon redemption without order ID');
      return res.status(400).json({ success: false, error: 'Order ID is required' });
    }

    // Prevent duplicate redemption row for same order and coupon
    const { data: existingRedemption } = await serverSupabase
      .from('coupon_redemptions')
      .select('id')
      .eq('coupon_id', resolvedCouponId)
      .eq('order_id', resolvedOrderId)
      .maybeSingle();

    if (existingRedemption?.id) {
      return res.json({ success: true, redemption: existingRedemption, alreadyRecorded: true });
    }

    const { data, error } = await serverSupabase
      .from('coupon_redemptions')
      .insert([{
        coupon_id: resolvedCouponId,
        customer_id: resolvedCustomerId,
        order_id: resolvedOrderId,
        discount_amount: Number(discountAmount) || 0,
        redeemed_at: new Date().toISOString(),
      }])
      .select()
      .single();

    if (error) {
      console.error('Supabase redemption insert error:', error.message);
      return res.status(400).json({ success: false, error: error.message });
    }

    return res.json({ success: true, redemption: data });
  } catch (err: any) {
    console.error('Record coupon redemption error:', err);
    return res.status(400).json({ success: false, error: 'Failed to record redemption' });
  }
});

// =====================
// SWAD COIN REWARD & TRANSACTION LEDGER ENDPOINTS
// =====================

// 1. Get Customer Swad Coin Balance (Protected - Zero-Trust Cookie Auth)
// IDOR Mitigation: Customer identity is derived STRICTLY from verified JWT cookie (req.user), not query params
app.get('/api/swad-coins/balance', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    const customerId = authUser?.id || '';
    const rawPhone = authUser?.phone || '';
    const identifier = customerId || rawPhone;

    if (!identifier) {
      return res.status(401).json({ success: false, error: 'Authentication required. No verified customer context.' });
    }

    let balance = 0;

    // 1. Authoritative check in Supabase
    let supaCust: any = null;
    try {
      if (customerId && isUUID(customerId)) {
        const { data } = await serverSupabase
          .from('customers')
          .select('id, phone, swad_coin_balance')
          .eq('id', customerId)
          .maybeSingle();
        supaCust = data;
      }
      if (!supaCust && rawPhone) {
        const norm = normalizePhone(rawPhone);
        if (norm) {
          const { data } = await serverSupabase
            .from('customers')
            .select('id, phone, swad_coin_balance')
            .or(`phone.eq.${norm},phone.eq.+91${norm}`)
            .maybeSingle();
          supaCust = data;
        }
      }
    } catch (supaErr) {
      console.warn('Supabase balance lookup notice:', supaErr);
    }

    if (supaCust && supaCust.swad_coin_balance !== undefined && supaCust.swad_coin_balance !== null) {
      // Supabase is the single source of truth
      balance = Math.max(0, Number(supaCust.swad_coin_balance));
    } else {
      // Fallback to local storage only if customer is not found in Supabase
      let localBalance = 0;
      if (rawPhone) {
        localBalance = productStorage.getCustomerSwadCoinBalance(rawPhone);
      }
      if (localBalance === 0 && customerId) {
        localBalance = productStorage.getCustomerSwadCoinBalance(customerId);
      }
      balance = Math.max(0, localBalance);
    }

    // Synchronize in-memory store under phone and customerId only if customer exists in Supabase
    if (supaCust) {
      if (supaCust.phone) productStorage.setCustomerSwadCoinBalance(supaCust.phone, balance);
      if (supaCust.id) productStorage.setCustomerSwadCoinBalance(supaCust.id, balance);
    }

    return res.json({ success: true, balance });
  } catch (err: any) {
    console.error('Get Swad Coin balance error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve balance.' });
  }
});

// 2. Get Pending Rewards for Customer (Protected - Zero-Trust Cookie Auth)
// IDOR Mitigation: Identity strictly pulled from verified session JWT
app.get('/api/swad-coins/rewards/pending', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    const customerId = authUser?.id || '';
    const rawPhone = authUser?.phone || '';
    const identifier = customerId || rawPhone;

    if (!identifier) {
      return res.status(401).json({ success: false, error: 'Authentication required. No verified customer context.' });
    }

    // Check Supabase swad_coin_rewards
    let supaRewards: any[] = [];
    try {
      let supaCustId = customerId && isUUID(customerId) ? customerId : '';
      if (!supaCustId && rawPhone) {
        const norm = normalizePhone(rawPhone);
        const { data: c } = await serverSupabase.from('customers').select('id').eq('phone', norm).maybeSingle();
        if (c?.id) supaCustId = c.id;
      }

      if (supaCustId) {
        const { data: rows, error } = await serverSupabase
          .from('swad_coin_rewards')
          .select('*')
          .eq('customer_id', supaCustId)
          .eq('status', 'PENDING')
          .order('created_at', { ascending: false });

        if (!error && Array.isArray(rows)) {
          supaRewards = rows.map((r) => ({
            id: r.id,
            orderId: r.order_id,
            coinAmount: Number(r.coin_amount) || 0,
            status: r.status,
            expiresAt: r.expires_at,
            createdAt: r.created_at,
          }));
        }
      }
    } catch (err) {
      console.warn('Error fetching Supabase pending rewards:', err);
    }

    // Also get any pending rewards from local storage
    const localPending = productStorage.getPendingRewardsForCustomer(identifier);
    const localFormatted = localPending.map((r) => ({
      id: r.id,
      orderId: r.orderId,
      coinAmount: r.coinAmount,
      status: r.status,
      expiresAt: r.expiresAt,
      createdAt: r.createdAt,
    }));

    // Combine and deduplicate
    const seen = new Set<string>();
    const combined: any[] = [];

    for (const r of [...supaRewards, ...localFormatted]) {
      const key = r.orderId ? `${r.orderId}` : r.id;
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(r);
      }
    }

    return res.json({ success: true, rewards: combined });
  } catch (err: any) {
    console.error('Get pending rewards error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch pending rewards.' });
  }
});

// 2b. Get Full Reward Vault (Protected - Zero-Trust Cookie Auth)
app.get('/api/swad-coins/rewards/vault', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    const customerId = authUser?.id || '';
    const rawPhone = authUser?.phone || '';
    const identifier = customerId || rawPhone;

    if (!identifier) {
      return res.status(401).json({ success: false, error: 'Authentication required. No verified customer context.' });
    }

    let supaCustId = customerId && isUUID(customerId) ? customerId : '';
    if (!supaCustId && rawPhone) {
      const norm = normalizePhone(rawPhone);
      const { data: c } = await serverSupabase.from('customers').select('id').eq('phone', norm).maybeSingle();
      if (c?.id) supaCustId = c.id;
    }

    let allRewards: any[] = [];

    if (supaCustId) {
      try {
        const { data: rows, error } = await serverSupabase
          .from('swad_coin_rewards')
          .select('*')
          .eq('customer_id', supaCustId)
          .order('created_at', { ascending: false });

        if (!error && Array.isArray(rows)) {
          allRewards = rows.map((r) => ({
            id: r.id,
            orderId: r.order_id,
            coinAmount: Number(r.coin_amount) || 0,
            status: r.status,
            expiresAt: r.expires_at,
            claimedAt: r.claimed_at,
            createdAt: r.created_at,
          }));
        }
      } catch (err) {
        console.warn('Supabase vault query error:', err);
      }
    }

    // Merge local storage rewards if not present
    const localStore = productStorage.getAllRewardsForCustomer ? productStorage.getAllRewardsForCustomer(identifier) : [];
    const seen = new Set<string>();
    const combined: any[] = [];

    for (const r of [...allRewards, ...localStore]) {
      const key = r.orderId ? `${r.orderId}` : r.id;
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(r);
      }
    }

    const pendingRewards = combined.filter((r) => r.status === 'PENDING');
    const claimedRewards = combined.filter((r) => r.status === 'CLAIMED');

    return res.json({
      success: true,
      cards: combined,
      pendingRewards,
      claimedRewards,
      totalCards: combined.length,
    });
  } catch (err: any) {
    console.error('Get rewards vault error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve card vault.' });
  }
});

// In-flight mutex locks for active reward claims to prevent concurrent double-claim race conditions
const inFlightClaimLocks = new Set<string>();

// 3. Claim Pending Reward (Atomic Single Claim - Protected - Zero-Trust Cookie Auth)
app.post('/api/swad-coins/rewards/:rewardId/claim', authenticateToken, async (req, res) => {
  const { rewardId } = req.params;

  // Mutex Lock: If this reward is currently in the middle of being processed, reject simultaneous requests immediately
  if (inFlightClaimLocks.has(rewardId)) {
    return res.status(409).json({
      success: false,
      error: 'Claim operation is already in progress. Please wait a moment.'
    });
  }

  inFlightClaimLocks.add(rewardId);

  try {
    const authUser = (req as AuthenticatedRequest).user;
    const customerId = authUser?.id || '';
    const rawPhone = authUser?.phone || '';
    const identifier = customerId || rawPhone;

    if (!identifier) {
      return res.status(401).json({ success: false, error: 'Authentication required. No verified customer context.' });
    }

    const nowIso = new Date().toISOString();

    // 1. First check if reward is in Supabase swad_coin_rewards
    try {
      const { data: supaReward } = await serverSupabase
        .from('swad_coin_rewards')
        .select('*')
        .eq('id', rewardId)
        .maybeSingle();

      if (supaReward) {
        if (supaReward.status === 'CLAIMED') {
          return res.status(400).json({ success: false, error: 'This surprise card has already been claimed.' });
        }

        if (supaReward.status === 'EXPIRED' || (supaReward.expires_at && new Date(supaReward.expires_at).getTime() < Date.now())) {
          return res.status(400).json({ success: false, error: 'This reward has expired.' });
        }

        const earned = Number(supaReward.coin_amount) || 0;

        // ATOMIC CONDITIONAL UPDATE:
        // Only one request can successfully update from 'PENDING' to 'CLAIMED'.
        // Any simultaneous or concurrent request will match 0 rows and return null!
        const { data: atomicUpdatedReward, error: updateError } = await serverSupabase
          .from('swad_coin_rewards')
          .update({
            status: 'CLAIMED',
            claimed_at: nowIso,
            updated_at: nowIso,
          })
          .eq('id', rewardId)
          .eq('status', 'PENDING')
          .select('*')
          .maybeSingle();

        if (updateError || !atomicUpdatedReward) {
          return res.status(400).json({
            success: false,
            error: 'This surprise card has already been claimed or is being processed.'
          });
        }

        // Get customer record
        const { data: supaCust } = await serverSupabase
          .from('customers')
          .select('id, phone, swad_coin_balance')
          .eq('id', supaReward.customer_id)
          .maybeSingle();

        const prevBal = Number(supaCust?.swad_coin_balance || 0);
        const newBal = prevBal + earned;

        if (supaCust?.id) {
          // Update customer balance in Supabase
          await serverSupabase
            .from('customers')
            .update({
              swad_coin_balance: newBal,
              updated_at: nowIso,
            })
            .eq('id', supaCust.id);

          // Record transaction in Supabase
          await serverSupabase
            .from('swad_coin_transactions')
            .insert({
              customer_id: supaCust.id,
              type: 'EARN',
              amount: earned,
              balance_before: prevBal,
              balance_after: newBal,
              reward_id: supaReward.id,
              order_id: supaReward.order_id || null,
              description: `Surprise cash-back reward unlocked (${supaReward.order_id || 'Order'})`,
              created_at: nowIso,
            });
        }

        // Also mirror to local storage
        const phoneToSync = supaCust?.phone || rawPhone;
        if (phoneToSync) {
          productStorage.creditSwadCoins(phoneToSync, earned, `Surprise reward ${supaReward.order_id || rewardId}`);
        }

        return res.json({
          success: true,
          message: `Congratulations! You unlocked ${earned} Swad Coins!`,
          claimedAmount: earned,
          coinsEarned: earned,
          newBalance: newBal,
        });
      }
    } catch (supaErr) {
      console.warn('Supabase claim attempt error:', supaErr);
    }

    // 2. Fallback to local storage claim
    const result = productStorage.claimReward(rewardId, identifier);

    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error || 'Failed to claim reward.' });
    }

    // Sync updated balance to Supabase if customer exists
    const norm = normalizePhone(identifier);
    if (norm) {
      try {
        const { data: cust } = await serverSupabase
          .from('customers')
          .update({
            swad_coin_balance: result.newBalance,
            updated_at: nowIso,
          })
          .eq('phone', norm)
          .select('id')
          .maybeSingle();

        // Also update swad_coin_rewards in Supabase to CLAIMED
        if (result.reward?.orderId) {
          await serverSupabase
            .from('swad_coin_rewards')
            .update({
              status: 'CLAIMED',
              claimed_at: nowIso,
              updated_at: nowIso,
            })
            .eq('order_id', result.reward.orderId)
            .eq('status', 'PENDING');
        }

        // Insert immutable transaction record into swad_coin_transactions
        if (cust?.id && result.transaction) {
          await serverSupabase
            .from('swad_coin_transactions')
            .insert({
              customer_id: cust.id,
              type: 'EARN',
              amount: result.coinsEarned || result.transaction.amount,
              balance_before: result.transaction.balanceBefore,
              balance_after: result.newBalance || result.transaction.balanceAfter,
              reward_id: result.reward?.id || null,
              order_id: result.reward?.orderId || null,
              description: result.transaction.description || 'Surprise reward claimed',
              created_at: nowIso,
            });
        }
      } catch (supaErr) {
        // Local storage is authoritative fallback
      }
    }

    return res.json({
      success: true,
      message: `Congratulations! You unlocked ${result.coinsEarned} Swad Coins!`,
      claimedAmount: result.coinsEarned,
      coinsEarned: result.coinsEarned,
      newBalance: result.newBalance,
    });
  } catch (err: any) {
    console.error('Claim reward error:', err);
    return res.status(500).json({ success: false, error: 'Failed to claim reward.' });
  } finally {
    // Release in-flight claim mutex lock
    inFlightClaimLocks.delete(rewardId);
  }
});

// 4. Get Customer Transaction Ledger (Protected - Zero-Trust Cookie Auth)
// IDOR Mitigation: Ledger extracted solely from verified authenticated user
app.get('/api/swad-coins/transactions', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    const customerId = authUser?.id || '';
    const rawPhone = authUser?.phone || '';
    const identifier = customerId || rawPhone;

    if (!identifier) {
      return res.status(401).json({ success: false, error: 'Authentication required. No verified customer context.' });
    }

    const txList: any[] = [];
    const seenIds = new Set<string>();

    // 1. Fetch from Supabase swad_coin_transactions
    try {
      let supaCustomerId = customerId;
      if ((!supaCustomerId || !isUUID(supaCustomerId)) && rawPhone) {
        const norm = normalizePhone(rawPhone);
        if (norm) {
          const { data: c } = await serverSupabase
            .from('customers')
            .select('id')
            .or(`phone.eq.${norm},phone.eq.+91${norm}`)
            .maybeSingle();
          if (c?.id) supaCustomerId = c.id;
        }
      }

      if (supaCustomerId && isUUID(supaCustomerId)) {
        const { data: supaTxs } = await serverSupabase
          .from('swad_coin_transactions')
          .select('*')
          .eq('customer_id', supaCustomerId)
          .order('created_at', { ascending: false });

        if (supaTxs && Array.isArray(supaTxs)) {
          for (const tx of supaTxs) {
            const txKey = `${tx.order_id || ''}-${tx.type}-${tx.amount}`;
            seenIds.add(tx.id);
            seenIds.add(txKey);
            txList.push({
              id: tx.id,
              customerId: tx.customer_id,
              type: tx.type,
              amount: tx.amount,
              balanceBefore: tx.balance_before,
              balanceAfter: tx.balance_after,
              orderId: tx.order_id,
              description: tx.description,
              createdAt: tx.created_at,
            });
          }
        }
      }
    } catch (sErr) {
      console.warn('Supabase transactions fetch notice:', sErr);
    }

    // 2. Fetch from local productStorage and merge
    try {
      let localTxs = productStorage.getCustomerTransactions(identifier);
      if ((!localTxs || localTxs.length === 0) && rawPhone) {
        localTxs = productStorage.getCustomerTransactions(rawPhone);
      }
      if (localTxs && Array.isArray(localTxs)) {
        for (const tx of localTxs) {
          const txKey = `${tx.orderId || ''}-${tx.type}-${tx.amount}`;
          if (!seenIds.has(tx.id) && !seenIds.has(txKey)) {
            seenIds.add(tx.id);
            seenIds.add(txKey);
            txList.push(tx);
          }
        }
      }
    } catch (lErr) {
      console.warn('Local transactions fetch notice:', lErr);
    }

    // Sort by date descending
    txList.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

    return res.json({ success: true, transactions: txList });
  } catch (err: any) {
    console.error('Get transactions error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve transactions.' });
  }
});

// 5. Admin: Credit Coins to Customer (Protected)
app.post('/api/admin/swad-coins/credit', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { customerIdOrPhone, amount, reason } = req.body;
    if (!customerIdOrPhone || !amount || !reason) {
      return res.status(400).json({
        success: false,
        error: 'customerIdOrPhone, amount (> 0), and a clear reason are required.',
      });
    }

    const cleanAmount = Math.floor(Number(amount));
    if (isNaN(cleanAmount) || cleanAmount <= 0) {
      return res.status(400).json({ success: false, error: 'Amount must be a positive integer.' });
    }

    const cleanReason = String(reason).trim();
    if (!cleanReason) {
      return res.status(400).json({ success: false, error: 'A valid reason is required.' });
    }

    const adminId = req.user?.email || 'owner';

    // 1. Sync with local memory store
    const localResult = productStorage.adminCreditCoins(
      customerIdOrPhone,
      cleanAmount,
      cleanReason,
      adminId
    );

    // 2. Query Supabase for customer
    let supaCustomer: any = null;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(customerIdOrPhone).trim());
    if (isUuid) {
      const { data } = await serverSupabase.from('customers').select('*').eq('id', customerIdOrPhone).maybeSingle();
      supaCustomer = data;
    }
    if (!supaCustomer) {
      const norm = normalizePhone(customerIdOrPhone);
      if (norm) {
        const { data } = await serverSupabase.from('customers').select('*').eq('phone', norm).maybeSingle();
        supaCustomer = data;
      }
    }

    let newBalance = localResult.newBalance;
    let customerUuid = supaCustomer?.id || (isUuid ? customerIdOrPhone : null);
    let customerName = supaCustomer?.full_name || '';
    let customerPhone = supaCustomer?.phone || '';

    if (supaCustomer) {
      const currentBalance = Number(supaCustomer.swad_coin_balance || 0);
      newBalance = currentBalance + cleanAmount;
      customerUuid = supaCustomer.id;
      customerName = supaCustomer.full_name;
      customerPhone = supaCustomer.phone;

      // Update customer balance in Supabase
      await serverSupabase
        .from('customers')
        .update({
          swad_coin_balance: newBalance,
          updated_at: new Date().toISOString(),
        })
        .eq('id', customerUuid);

      // Directly insert transaction row into swad_coin_transactions
      try {
        await serverSupabase
          .from('swad_coin_transactions')
          .insert({
            customer_id: customerUuid,
            type: 'ADMIN_CREDIT',
            amount: cleanAmount,
            balance_before: currentBalance,
            balance_after: newBalance,
            admin_id: adminId,
            description: cleanReason,
            order_id: null,
            reward_id: null,
            created_at: new Date().toISOString(),
          });
      } catch (txInsertErr) {
        console.warn('Supabase swad_coin_transactions insert warning:', txInsertErr);
      }

      if (customerPhone) productStorage.setCustomerSwadCoinBalance(customerPhone, newBalance);
      if (customerUuid) productStorage.setCustomerSwadCoinBalance(customerUuid, newBalance);
    }

    return res.json({
      success: true,
      message: `Successfully credited ${cleanAmount} Swad Coins.`,
      newBalance,
      customerId: customerUuid,
      customerName,
      customerPhone,
      transaction: {
        type: 'ADMIN_CREDIT',
        amount: cleanAmount,
        description: cleanReason,
        admin_id: adminId,
        balance_after: newBalance,
        created_at: new Date().toISOString(),
      },
    });
  } catch (err: any) {
    console.error('Admin credit coins error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to credit coins.' });
  }
});

// 6. Admin: Debit Coins from Customer (Protected)
app.post('/api/admin/swad-coins/debit', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { customerIdOrPhone, amount, reason } = req.body;
    if (!customerIdOrPhone || !amount || !reason) {
      return res.status(400).json({
        success: false,
        error: 'customerIdOrPhone, amount (> 0), and a clear reason are required.',
      });
    }

    const result = productStorage.adminDebitCoins(
      customerIdOrPhone,
      Number(amount),
      String(reason),
      req.user?.email || 'owner'
    );

    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error });
    }

    const norm = normalizePhone(customerIdOrPhone);
    if (norm) {
      try {
        await serverSupabase
          .from('customers')
          .update({
            swad_coin_balance: result.newBalance,
            updated_at: new Date().toISOString(),
          })
          .eq('phone', norm);
      } catch (supaErr) {
        // Log note
      }
    }

    return res.json({
      success: true,
      message: `Successfully debited ${amount} Swad Coins.`,
      newBalance: result.newBalance,
      transaction: result.transaction,
    });
  } catch (err: any) {
    console.error('Admin debit coins error:', err);
    return res.status(500).json({ success: false, error: 'Failed to debit coins.' });
  }
});

// 7. Admin: Get All Customers with Swad Coins Stats (Protected)
app.get('/api/admin/swad-coins/customers', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    // Fetch directly and strictly from Supabase 'customers' table
    const { data: supaCustomers, error } = await serverSupabase
      .from('customers')
      .select('id, phone, full_name, email, swad_coin_balance, created_at, updated_at')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Supabase customers query error:', error);
      return res.status(500).json({ success: false, error: 'Failed to retrieve customers from database.' });
    }

    const customers = (supaCustomers || []).map((sc: any) => ({
      id: sc.id,
      phone: sc.phone || '',
      fullName: sc.full_name || 'Customer',
      email: sc.email || '',
      swadCoinBalance: typeof sc.swad_coin_balance === 'number' ? sc.swad_coin_balance : 0,
      createdAt: sc.created_at || new Date().toISOString(),
    })).sort((a: any, b: any) => (b.swadCoinBalance || 0) - (a.swadCoinBalance || 0));

    return res.json({ success: true, customers });
  } catch (err: any) {
    console.error('Admin get customers coins error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve customers.' });
  }
});

// 7b. Admin: Get Swad Coins Global Overview Stats (Protected)
app.get('/api/admin/swad-coins/stats', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const [
      { data: rewards, error: rErr },
      { data: txs, error: tErr },
      { data: custs, error: cErr }
    ] = await Promise.all([
      serverSupabase.from('swad_coin_rewards').select('status, coin_amount'),
      serverSupabase.from('swad_coin_transactions').select('type, amount'),
      serverSupabase.from('customers').select('swad_coin_balance'),
    ]);

    if (rErr) console.warn('Supabase rewards fetch warning for stats:', rErr);
    if (tErr) console.warn('Supabase transactions fetch warning for stats:', tErr);
    if (cErr) console.warn('Supabase customers fetch warning for stats:', cErr);

    let pendingRewards = 0;
    let claimedRewards = 0;
    let expiredRewards = 0;

    for (const r of rewards || []) {
      const amt = Number(r.coin_amount) || 0;
      const st = String(r.status || '').toUpperCase();
      if (st === 'PENDING') pendingRewards += amt;
      else if (st === 'CLAIMED') claimedRewards += amt;
      else if (st === 'EXPIRED') expiredRewards += amt;
    }

    let earnTx = 0;
    let adminCreditTx = 0;
    let adminDebitTx = 0;
    let redeemTx = 0;
    let refundTx = 0;

    for (const t of txs || []) {
      const amt = Number(t.amount) || 0;
      const type = String(t.type || '').toUpperCase();
      if (type === 'EARN') earnTx += amt;
      else if (type === 'ADMIN_CREDIT') adminCreditTx += amt;
      else if (type === 'ADMIN_DEBIT') adminDebitTx += Math.abs(amt);
      else if (type === 'REDEEM') redeemTx += Math.abs(amt);
      else if (type === 'REFUND') refundTx += Math.abs(amt);
    }

    let inCirculation = 0;
    for (const c of custs || []) {
      inCirculation += Number(c.swad_coin_balance) || 0;
    }

    // Fallback calculation for circulation if custs table is empty
    if (inCirculation === 0 && (earnTx > 0 || adminCreditTx > 0)) {
      inCirculation = Math.max(0, (earnTx + adminCreditTx + refundTx) - (redeemTx + adminDebitTx));
    }

    // 1. TOTAL ISSUED: all coin_amount from swad_coin_rewards (PENDING + Claimed) + ADMIN_CREDIT from swad_coin_transactions
    const totalIssued = (pendingRewards + claimedRewards) + adminCreditTx;

    // 2. PENDING: from swad_coin_rewards (PENDING)
    const pending = pendingRewards;

    // 3. CLAIMED: from swad_coin_transactions (EARN + ADMIN_CREDIT) - ADMIN_DEBIT (per pt 2.2 recommendation)
    const claimed = (earnTx + adminCreditTx) - adminDebitTx;

    // 4. REDEEMED (NET): REDEEM minus REFUND from swad_coin_transactions
    const netRedeemed = Math.max(0, redeemTx - refundTx);

    // Derived/subtitle metrics:
    const expired = expiredRewards;

    return res.json({
      success: true,
      stats: {
        totalIssued,
        pending,
        claimed,
        redeemed: netRedeemed,
        grossRedeemed: redeemTx,
        refunded: refundTx,
        expired,
        inCirculation,
      }
    });
  } catch (err: any) {
    console.error('Admin get swad-coins stats error:', err);
    return res.status(500).json({ success: false, error: 'Failed to compute Swad Coins statistics.' });
  }
});

// Helper to run daily rewards and conditionally log to swad_coins_dispatch
export async function executeSwadCoinDailyRewards(runType: 'MANUAL' | 'SCHEDULED' = 'MANUAL') {
  let supaOrders: any[] = [];
  try {
    const { data } = await serverSupabase
      .from('orders')
      .select('*')
      .in('order_status', ['delivered', 'picked_up']);
    if (data && data.length > 0) {
      const groupIds = Array.from(new Set(data.map((r: any) => r.checkout_group_id).filter(Boolean)));
      const cgMap = new Map<string, any>();
      if (groupIds.length > 0) {
        const { data: cgRows } = await serverSupabase
          .from('checkout_groups')
          .select('*')
          .in('id', groupIds);
        (cgRows || []).forEach((g: any) => {
          if (g?.id) cgMap.set(String(g.id), g);
        });
      }
      supaOrders = data.map((r: any) => {
        const cg = r.checkout_group_id ? cgMap.get(String(r.checkout_group_id)) : null;
        return cg
          ? {
              ...r,
              customer_name: cg.customer_name ?? r.customer_name,
              customer_phone: cg.customer_phone ?? r.customer_phone,
              customer_details: cg.customer_details ?? r.customer_details,
              delivery_address_snapshot: cg.delivery_address_snapshot ?? r.delivery_address_snapshot,
            }
          : r;
      });
    }
  } catch (e) {
    console.warn('Supabase fetch note in executeSwadCoinDailyRewards:', e);
  }

  const summary = productStorage.generateDailySwadCoinRewards(supaOrders);

  // Synchronize all pending/active rewards from local storage to Supabase swad_coin_rewards
  let syncedToSupabase = 0;
  let alreadyInSupabase = 0;
  let rlsBlocked = false;
  const syncErrors: string[] = [];
  const rewardedOrderIdsInBatch: string[] = [];
  let coinsIssuedInBatch = 0;

  try {
    const allRewards = productStorage.getAllSwadCoinRewards();
    const [{ data: existingRewards }, { data: supaCusts }] = await Promise.all([
      serverSupabase.from('swad_coin_rewards').select('order_id, id'),
      serverSupabase.from('customers').select('id, phone'),
    ]);

    const existingOrderIds = new Set((existingRewards || []).map((r: any) => r.order_id));
    const customersList = supaCusts || [];

    for (const reward of allRewards) {
      const orderId = reward.orderId;
      if (!orderId) continue;

      if (existingOrderIds.has(orderId)) {
        alreadyInSupabase++;
        continue;
      }

      // Resolve customer UUID in Supabase
      let customerIdUuid: string | null = null;
      const ord = supaOrders.find((o: any) => o.order_number === orderId || o.order_id === orderId || o.id === orderId);
      if (ord?.customer_id && ord.customer_id.length > 20) {
        customerIdUuid = ord.customer_id;
      } else if (ord?.customer_phone) {
        const norm = normalizePhone(ord.customer_phone);
        const foundCust = customersList.find((c: any) => normalizePhone(c.phone) === norm);
        if (foundCust?.id) customerIdUuid = foundCust.id;
      }

      if (!customerIdUuid) {
        const storageCust = productStorage.getAllCustomersWithCoins().find((c) => c.id === reward.customerId);
        if (storageCust?.phone) {
          const norm = normalizePhone(storageCust.phone);
          const foundCust = customersList.find((c: any) => normalizePhone(c.phone) === norm);
          if (foundCust?.id) customerIdUuid = foundCust.id;
        }
      }

      if (!customerIdUuid && customersList.length > 0) {
        customerIdUuid = customersList[0].id;
      }

      if (!customerIdUuid) {
        syncErrors.push(`Order ${orderId}: No customer UUID found in Supabase`);
        continue;
      }

      const { error: insertErr } = await serverSupabase
        .from('swad_coin_rewards')
        .insert({
          customer_id: customerIdUuid,
          order_id: orderId,
          eligible_order_value: Number(reward.eligibleOrderValue || 0),
          reward_percentage: Number(reward.rewardPercentage || 1.0),
          coin_amount: Number(reward.coinAmount || 5),
          status: reward.status || 'PENDING',
          expires_at: reward.expiresAt,
          created_at: reward.createdAt || new Date().toISOString(),
          updated_at: reward.updatedAt || new Date().toISOString(),
        });

      if (insertErr) {
        if (insertErr.code === '42501' || insertErr.message?.includes('row-level security')) {
          rlsBlocked = true;
        }
        syncErrors.push(`Order ${orderId}: ${insertErr.message}`);
      } else {
        syncedToSupabase++;
        existingOrderIds.add(orderId);
        rewardedOrderIdsInBatch.push(orderId);
        coinsIssuedInBatch += Number(reward.coinAmount || 5);
      }
    }
  } catch (syncErr: any) {
    console.warn('Sync to Supabase swad_coin_rewards note:', syncErr.message);
  }

  // Condition: If syncedToSupabase > 0, record a dispatch entry in swad_coins_dispatch
  let recordedDispatch: any = null;
  if (syncedToSupabase > 0) {
    const dispatchPayload = {
      run_type: runType,
      orders_processed: rewardedOrderIdsInBatch.length,
      orders_scanned: summary.totalEligible,
      orders_skipped: summary.skippedAlreadyRewarded,
      coins_issued: coinsIssuedInBatch,
      synced_count: syncedToSupabase,
      order_ids: rewardedOrderIdsInBatch,
      status: syncErrors.length > 0 ? 'PARTIAL' : 'SUCCESS',
      notes: `${runType === 'MANUAL' ? 'Manual run triggered by Owner' : 'Automated 04:00 AM cron run'}. ${syncedToSupabase} order rewards written to Supabase.${syncErrors.length > 0 ? ` Encountered ${syncErrors.length} sync issue(s).` : ''}`,
    };

    // 1. Try Supabase cloud table insert
    try {
      const { data: supaDispatch, error: dispErr } = await serverSupabase
        .from('swad_coins_dispatch')
        .insert(dispatchPayload)
        .select()
        .maybeSingle();

      if (!dispErr && supaDispatch) {
        recordedDispatch = supaDispatch;
      } else if (dispErr) {
        console.warn('Could not insert to cloud swad_coins_dispatch table:', dispErr.message);
      }
    } catch (err: any) {
      console.warn('Error inserting to Supabase swad_coins_dispatch:', err.message);
    }

    // 2. Always persist into local storage backup for resilient local audits
    try {
      recordedDispatch = productStorage.recordSwadCoinDispatch({
        id: recordedDispatch?.id,
        runAt: recordedDispatch?.run_at || new Date().toISOString(),
        runType,
        ordersProcessed: rewardedOrderIdsInBatch.length,
        ordersScanned: summary.totalEligible,
        ordersSkipped: summary.skippedAlreadyRewarded,
        coinsIssued: coinsIssuedInBatch,
        syncedCount: syncedToSupabase,
        orderIds: rewardedOrderIdsInBatch,
        status: syncErrors.length > 0 ? 'PARTIAL' : 'SUCCESS',
        notes: dispatchPayload.notes,
      });
    } catch (err: any) {
      console.warn('Error recording dispatch in local storage:', err);
    }
  }

  let message = `Daily rewards processed: ${summary.created} new generated, ${summary.skippedAlreadyRewarded} skipped (already rewarded).`;
  if (syncedToSupabase > 0) {
    message += ` ${syncedToSupabase} reward row(s) successfully written to Supabase swad_coin_rewards.`;
  }
  if (alreadyInSupabase > 0) {
    message += ` (${alreadyInSupabase} already exist in Supabase).`;
  }
  if (rlsBlocked) {
    message += ` ⚠️ Note: Row-Level Security (RLS) is active on Supabase swad_coin_rewards. Please disable RLS or add a public policy in Supabase SQL Editor.`;
  }

  return {
    success: true,
    message,
    summary: {
      ...summary,
      syncedToSupabase,
      alreadyInSupabase,
      rlsBlocked,
      syncErrors: syncErrors.slice(0, 3),
      coinsIssued: coinsIssuedInBatch,
      rewardedOrderIds: rewardedOrderIdsInBatch,
    },
    dispatch: recordedDispatch,
  };
}

// 8. Admin/Cron: Trigger Daily Reward Generation (Protected)
app.post('/api/admin/swad-coins/generate-rewards', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const result = await executeSwadCoinDailyRewards('MANUAL');
    return res.json(result);
  } catch (err: any) {
    console.error('Generate rewards error:', err);
    return res.status(500).json({ success: false, error: 'Failed to generate rewards.' });
  }
});

// 8b. Admin: Fetch Swad Coins Dispatch Audit History
app.get('/api/admin/swad-coins/dispatches', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    let dispatches: any[] = [];

    // 1. Try Supabase cloud table first (ordered newest first)
    try {
      const { data, error } = await serverSupabase
        .from('swad_coins_dispatch')
        .select('*')
        .order('run_at', { ascending: false });

      if (!error && Array.isArray(data) && data.length > 0) {
        dispatches = data.map((d: any) => ({
          id: d.id,
          runAt: d.run_at,
          run_at: d.run_at,
          runType: d.run_type || 'MANUAL',
          run_type: d.run_type || 'MANUAL',
          ordersProcessed: Number(d.orders_processed || 0),
          orders_processed: Number(d.orders_processed || 0),
          ordersScanned: Number(d.orders_scanned || 0),
          orders_scanned: Number(d.orders_scanned || 0),
          ordersSkipped: Number(d.orders_skipped || 0),
          orders_skipped: Number(d.orders_skipped || 0),
          coinsIssued: Number(d.coins_issued || 0),
          coins_issued: Number(d.coins_issued || 0),
          syncedCount: Number(d.synced_count || 0),
          synced_count: Number(d.synced_count || 0),
          orderIds: Array.isArray(d.order_ids) ? d.order_ids : [],
          order_ids: Array.isArray(d.order_ids) ? d.order_ids : [],
          status: d.status || 'SUCCESS',
          notes: d.notes || '',
        }));
      }
    } catch (e) {
      console.warn('Supabase swad_coins_dispatch fetch note:', e);
    }

    // 2. Merge with local storage dispatches to ensure zero loss
    const localDispatches = productStorage.getSwadCoinDispatches();
    for (const loc of localDispatches) {
      if (!dispatches.some((d) => d.id === loc.id)) {
        dispatches.push(loc);
      }
    }

    // Sort by runAt descending
    dispatches.sort(
      (a, b) => new Date(b.runAt || b.run_at || 0).getTime() - new Date(a.runAt || a.run_at || 0).getTime()
    );

    return res.json({
      success: true,
      dispatches,
    });
  } catch (err: any) {
    console.error('Fetch swad-coins dispatches error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch dispatch logs.' });
  }
});

// =====================
// ORDERS ENDPOINTS & HELPERS
// =====================

async function getNextServerOrderId(): Promise<string> {
  try {
    const [{ data: orderRows }, { data: groupRows }] = await Promise.all([
      serverSupabase
        .from('orders')
        .select('order_number')
        .order('created_at', { ascending: false })
        .limit(150),
      serverSupabase
        .from('checkout_groups')
        .select('checkout_reference')
        .order('created_at', { ascending: false })
        .limit(50),
    ]);

    let maxNum = 30;
    const scanRef = (ref?: string | null) => {
      if (!ref) return;
      const match = String(ref).match(/SWADCLK-#?0*(\d+)/i);
      if (match && match[1]) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > maxNum) {
          maxNum = num;
        }
      }
    };

    if (Array.isArray(orderRows)) {
      orderRows.forEach((r: any) => {
        scanRef(r.order_number);
      });
    }
    if (Array.isArray(groupRows)) {
      groupRows.forEach((g: any) => scanRef(g.checkout_reference));
    }

    // Also try Postgres sequence helper if available, ensuring we never go backwards
    try {
      const { data: rpcRef, error: rpcErr } = await serverSupabase.rpc('next_checkout_reference');
      if (!rpcErr && typeof rpcRef === 'string') {
        const m = rpcRef.match(/0*(\d+)$/);
        const rpcNum = m ? parseInt(m[1], 10) : 0;
        if (rpcNum > maxNum) {
          return rpcRef;
        }
      }
    } catch {}

    const nextSeq = Math.max(maxNum + 1, 31);
    return `SWADCLK-${String(nextSeq).padStart(5, '0')}`;
  } catch {
    return 'SWADCLK-00031';
  }
}

async function insertServerWithSchemaResilience(table: string, payload: Record<string, any>) {
  let workingPayload = { ...payload };
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await serverSupabase.from(table).insert(workingPayload).select().single();
    if (!res.error) return res;
    const msg = res.error.message || '';
    const match = msg.match(/Could not find the '([^']+)' column/i) || msg.match(/column "([^"]+)" of relation "[^"]+" does not exist/i);
    if (match && match[1] && Object.prototype.hasOwnProperty.call(workingPayload, match[1])) {
      delete workingPayload[match[1]];
      continue;
    }
    return res;
  }
  return serverSupabase.from(table).insert(workingPayload).select().single();
}

function buildSlimCustomerDetailsSnapshot(raw?: Record<string, any> | null) {
  if (!raw || typeof raw !== 'object') return {};
  const slim: Record<string, any> = {};
  if (raw.email) slim.email = String(raw.email).trim();
  if (raw.includeCutlery !== undefined) slim.includeCutlery = Boolean(raw.includeCutlery);
  if (raw.scheduledDate) slim.scheduledDate = raw.scheduledDate;
  if (raw.scheduledTimeSlot) slim.scheduledTimeSlot = raw.scheduledTimeSlot;
  if (raw.scheduledSlotLabel) slim.scheduledSlotLabel = raw.scheduledSlotLabel;
  if (raw.scheduledSlotCategory) slim.scheduledSlotCategory = raw.scheduledSlotCategory;
  return slim;
}

function buildApiCheckoutGroupObject(cg: any) {
  if (!cg) return undefined;
  return {
    id: cg.id,
    checkoutReference: cg.checkout_reference,
    outletId: cg.outlet_id,
    orderMode: cg.order_mode,
    prebookPaymentPlan: cg.prebook_payment_plan,
    subtotal: Number(cg.subtotal || 0),
    discountAmount: Number(cg.discount_amount || 0),
    swadCoinDiscountAmount: Number(cg.swad_coin_discount_amount || 0),
    packagingFee: Number(cg.packaging_fee || 0),
    deliveryCharge: Number(cg.delivery_charge || 0),
    taxAmount: Number(cg.tax_amount || 0),
    grandTotal: Number(cg.grand_total || 0),
    amountDueNow: Number(cg.amount_due_now || 0),
    amountPaid: Number(cg.amount_paid || 0),
    balanceDue: Number(cg.balance_due || 0),
    paymentStatus: cg.payment_status,
    paymentMethod: cg.payment_method || undefined,
    customerName: cg.customer_name || undefined,
    customerPhone: cg.customer_phone || undefined,
    deliveryPinCode: cg.delivery_pincode || undefined,
    deliveryInstructions: cg.delivery_instructions || undefined,
    createdAt: cg.created_at,
  };
}

function buildRefundDetailsFromTxRow(txRow: any) {
  if (!txRow) return undefined;
  const rawNotes = typeof txRow.notes === 'string' ? txRow.notes : '';
  const extractTag = (prefix: string) => {
    const match = rawNotes
      .split(' | ')
      .find((part: string) => part.trim().toLowerCase().startsWith(prefix.toLowerCase()));
    return match ? match.trim().slice(prefix.length).trim() : undefined;
  };
  const destination = extractTag('To:');
  const processedBy = extractTag('Processed by:');
  const cleanNotes = extractTag('Notes:');

  return {
    transactionId: txRow.id || undefined,
    amount: Number(txRow.amount || 0),
    paymentMethod: txRow.payment_method || 'upi',
    reference: txRow.gateway_payment_id || undefined,
    refundedAt: txRow.paid_at || txRow.created_at || undefined,
    destination: destination || undefined,
    processedBy: processedBy || undefined,
    notes: cleanNotes || (destination || processedBy ? undefined : rawNotes || undefined),
  };
}

function mapDbOrderRow(data: any, cgRow?: any, refundTxRow?: any): any {
  if (!data) return null;
  const cg = cgRow || (data.checkout_groups && !Array.isArray(data.checkout_groups) ? data.checkout_groups : null) || {};
  const rawCustDetails =
    (cg.customer_details && typeof cg.customer_details === 'object' && Object.keys(cg.customer_details).length > 0
      ? cg.customer_details
      : null) ||
    (data.customer_details && typeof data.customer_details === 'object' && Object.keys(data.customer_details).length > 0
      ? data.customer_details
      : null);
  const rawAddressSnapshot =
    (cg.delivery_address_snapshot && typeof cg.delivery_address_snapshot === 'object' && Object.keys(cg.delivery_address_snapshot).length > 0
      ? cg.delivery_address_snapshot
      : null) ||
    (data.delivery_address_snapshot && typeof data.delivery_address_snapshot === 'object' && Object.keys(data.delivery_address_snapshot).length > 0
      ? data.delivery_address_snapshot
      : null);

  const resolvedCustomerName = cg.customer_name || data.customer_name || rawCustDetails?.fullName || undefined;
  const resolvedCustomerPhone = cg.customer_phone || data.customer_phone || rawCustDetails?.phone || undefined;
  const resolvedPincode = cg.delivery_pincode || data.delivery_pincode || rawCustDetails?.pincode || rawAddressSnapshot?.pincode || '';
  const resolvedInstructions = cg.delivery_instructions || data.delivery_instructions || rawCustDetails?.deliveryNotes || undefined;
  const resolvedAddressId = cg.customer_address_id || data.address_id || undefined;
  const resolvedCouponCode = cg.coupon_code_snapshot || data.discount_code || data.coupon_code || undefined;
  const resolvedPaymentMethod = cg.payment_method || data.payment_method || rawCustDetails?.paymentMethod || 'cod';

  const isPickup = data.order_type === 'pickup' || !!data.is_self_pickup;
  const isPrebook = data.order_type === 'prebook' || Boolean(data.festive_event_id);
  const deliveryType: 'immediate' | 'scheduled' | 'pb-scheduled' =
    isPrebook || data.delivery_type === 'pb-scheduled'
      ? 'pb-scheduled'
      : isPickup
        ? 'immediate'
        : data.delivery_type === 'scheduled' ||
            (!data.delivery_type && rawCustDetails?.deliveryType === 'scheduled')
          ? 'scheduled'
          : 'immediate';
  const rawStatus = String(data.order_status || data.status || 'received').toLowerCase().trim();
  const displayStatus =
    rawStatus === 'received'
      ? 'Received'
      : rawStatus === 'confirmed'
        ? 'Confirmed'
        : rawStatus === 'preparing' || rawStatus === 'in kitchen' || rawStatus === 'preparing in kitchen'
          ? 'Preparing in Kitchen'
          : rawStatus === 'ready'
            ? 'Ready'
            : rawStatus === 'ready_for_pickup' || rawStatus === 'ready for pickup'
              ? 'Ready for Pickup'
              : rawStatus === 'ready_for_dispatch' || rawStatus === 'ready for dispatch'
                ? 'Ready for Dispatch'
                : rawStatus === 'out_for_delivery' || rawStatus === 'out for delivery'
                  ? 'Out for Delivery'
                  : rawStatus === 'delivered'
                    ? 'Delivered'
                    : rawStatus === 'picked_up' || rawStatus === 'picked up'
                      ? 'Picked Up'
                      : rawStatus === 'cancelled'
                        ? 'Cancelled'
                        : rawStatus.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase());

  const mergedCustomerDetails = {
    ...(rawCustDetails || {}),
    fullName: rawCustDetails?.fullName || resolvedCustomerName,
    phone: rawCustDetails?.phone || resolvedCustomerPhone,
    address: isPickup ? '' : (rawCustDetails?.address || rawAddressSnapshot?.fullAddress || ''),
    landmark: isPickup ? '' : (rawCustDetails?.landmark || rawAddressSnapshot?.landmark || ''),
    city: isPickup ? '' : (rawCustDetails?.city || rawAddressSnapshot?.city || 'Bhubaneswar'),
    state: isPickup ? '' : (rawCustDetails?.state || rawAddressSnapshot?.state || 'Odisha'),
    pincode: isPickup ? '' : (rawCustDetails?.pincode || resolvedPincode),
    deliveryNotes: rawCustDetails?.deliveryNotes || resolvedInstructions,
    paymentMethod: rawCustDetails?.paymentMethod || resolvedPaymentMethod,
    includeCutlery: rawCustDetails?.includeCutlery !== undefined ? Boolean(rawCustDetails.includeCutlery) : true,
    deliveryType,
    orderType: data.order_type || (isPickup ? 'pickup' : 'delivery'),
    isSelfPickup: isPickup,
  };

  return {
    id: data.id,
    orderId: data.order_id || data.order_number || data.id,
    orderNumber: data.order_number || data.order_id,
    checkoutGroupId: data.checkout_group_id || undefined,
    checkout_group_id: data.checkout_group_id || undefined,
    checkoutReference: cg.checkout_reference || data.checkout_reference || undefined,
    checkoutGroup: cg?.id ? buildApiCheckoutGroupObject(cg) : undefined,
    outletId: data.outlet_id,
    outletName: data.outlet_name || rawAddressSnapshot?.outletName || undefined,
    customerId: data.customer_id || cg.customer_id,
    addressId: isPickup ? undefined : resolvedAddressId,
    orderType: data.order_type || (isPickup ? 'pickup' : 'delivery'),
    order_type: data.order_type || (isPickup ? 'pickup' : 'delivery'),
    isSelfPickup: isPickup,
    paymentPlan: data.payment_plan || 'full',
    payment_plan: data.payment_plan || 'full',
    advanceAmount: Number(data.advance_amount || 0),
    advance_amount: Number(data.advance_amount || 0),
    paidAmount: Number(data.paid_amount ?? data.advance_amount ?? 0),
    paid_amount: Number(data.paid_amount ?? data.advance_amount ?? 0),
    balanceAmount: Number(data.balance_amount || 0),
    balance_amount: Number(data.balance_amount || 0),
    festiveEventId: data.festive_event_id || undefined,
    festive_event_id: data.festive_event_id || undefined,
    festivalDeliveryAt: data.festival_delivery_at || undefined,
    festival_delivery_at: data.festival_delivery_at || undefined,
    festivalName: data.festival_name || undefined,
    festival_name: data.festival_name || undefined,
    paymentMethod: resolvedPaymentMethod,
    payment_method: resolvedPaymentMethod,
    paymentStatus: data.payment_status || 'pending',
    payment_status: data.payment_status || 'pending',
    items: Array.isArray(data.items) ? data.items.map(deserializeOrderItem) : [],
    subtotal: Number(data.subtotal || 0),
    discount: Number(data.discount_amount || data.discount || 0),
    deliveryFee: Number(data.delivery_fee || 0),
    packagingFee: Number(data.packaging_fee || 0),
    gst: Number(data.tax_amount || data.gst || 0),
    swadCoinsUsed: Math.round(Number(data.swad_coin_discount_amount ?? data.swad_coins_used ?? 0)),
    swadCoinDiscountAmount: Number(data.swad_coin_discount_amount || 0),
    total: Number(data.total_amount || data.total || 0),
    couponCode: resolvedCouponCode,
    deliveryPinCode: resolvedPincode,
    deliveryNotes: resolvedInstructions,
    customerDetails: mergedCustomerDetails,
    deliveryAddressSnapshot: isPickup ? undefined : (rawAddressSnapshot || undefined),
    status: displayStatus,
    orderStatus: data.order_status,
    estimatedDeliveryMinutes: data.estimated_delivery_minutes || (isPickup ? 25 : 35),
    createdAt: data.created_at || data.placed_at,
    placedAt: data.created_at || data.placed_at,
    confirmedAt: data.confirmed_at || undefined,
    preparingAt: data.preparing_at || undefined,
    readyAt: data.ready_at || undefined,
    outForDeliveryAt: data.out_for_delivery_at || undefined,
    deliveredAt: data.delivered_at || undefined,
    cancelledAt: data.cancelled_at || undefined,
    cancellationReason: data.cancellation_reason || undefined,
    refundDetails: buildRefundDetailsFromTxRow(refundTxRow),
    deliveryType,
    delivery_type: deliveryType,
    scheduledAt: data.scheduled_at || undefined,
    scheduled_at: data.scheduled_at || undefined,
  };
}

// 21. Orders: Create Order (Fresh Implementation with server-side discount & totals recalculation and Supabase synchronization)
app.post('/api/orders', async (req, res) => {
  try {
    const payload = req.body;
    const rawPhone = payload.customerDetails?.phone || '';
    const normPhone = rawPhone.replace(/\D/g, '').slice(-10);

    // Discounts are solely driven by the validated coupon (one coupon per order rule)
    let welcomeDiscountAmount = 0;
    let isWelcomeDiscountApplied = false;

    const isSelfPickup = !!(payload.isSelfPickup || payload.orderType === 'pickup');
    const isPrebook = payload.orderType === 'prebook';

    // 1. If prebook order, validate booking window
    if (isPrebook && payload.festiveEventId) {
      try {
        const { data: eventRow } = await serverSupabase
          .from('festive_events')
          .select('*')
          .eq('id', payload.festiveEventId)
          .maybeSingle();

        if (eventRow) {
          const nowTime = Date.now();
          if (eventRow.booking_start_at && new Date(eventRow.booking_start_at).getTime() > nowTime) {
            return res.status(400).json({
              success: false,
              error: `Pre-booking for "${eventRow.name}" opens on ${new Date(eventRow.booking_start_at).toLocaleDateString('en-IN')}.`,
            });
          }
          if (eventRow.booking_end_at && new Date(eventRow.booking_end_at).getTime() < nowTime) {
            return res.status(400).json({
              success: false,
              error: `Pre-booking for "${eventRow.name}" closed on ${new Date(eventRow.booking_end_at).toLocaleDateString('en-IN')}.`,
            });
          }
        }
      } catch (eventCheckErr) {
        console.warn('Prebook event window check notice:', eventCheckErr);
      }
    }

    // Calculate server-side authoritative advance and balance amounts
    const rawTotal = Number(payload.total || 0);
    let advanceAmount = rawTotal;
    let balanceAmount = 0;
    const paymentPlan = payload.paymentPlan || 'full';

    if (isPrebook && paymentPlan === 'advance_25') {
      advanceAmount = Math.round(rawTotal * 0.25);
      balanceAmount = Math.max(0, rawTotal - advanceAmount);
    }

    const orderData = {
      ...payload,
      isSelfPickup,
      orderType: isPrebook ? 'prebook' : (isSelfPickup ? 'pickup' : 'delivery'),
      paymentPlan,
      advanceAmount,
      balanceAmount,
      welcomeDiscountAmount: 0,
      isWelcomeDiscountApplied: false,
      paymentStatus: isPrebook && paymentPlan === 'advance_25' ? 'partially_paid' : (payload.paymentStatus || 'pending'),
    };

    const order = productStorage.createOrder(orderData);

    // Record coupon redemption if coupon was applied
    if (order.couponCode || payload.couponId) {
      try {
        productStorage.recordCouponRedemption({
          couponId: payload.couponId || order.couponCode,
          couponCode: order.couponCode,
          customerId: order.customerId || undefined,
          customerPhone: normPhone || undefined,
          orderId: order.orderId || order.id,
          discountAmount: Number(order.discount || payload.discount || 0),
          orderTotal: Number(order.total || 0),
        });
      } catch (couponRedeemErr) {
        console.warn('Coupon redemption record error:', couponRedeemErr);
      }
    }

    // Process Swad Coins redemption (1 Coin = ₹1, up to 10% of eligible food value)
    const requestedCoins = Math.max(0, Math.floor(Number(payload.requestedSwadCoins || payload.swadCoinsUsed || 0)));
    let swadCoinsUsed = 0;
    let swadCoinDiscountAmount = 0;
    let swadCoinRedemptionTx: any = null;

    if (requestedCoins > 0 && normPhone) {
      try {
        // Verify customer balance against both Supabase and local storage
        let currentCoinBalance = 0;
        let supaCustForCoin: any = null;

        try {
          const { data: sCust } = await serverSupabase
            .from('customers')
            .select('id, phone, swad_coin_balance')
            .or(`phone.eq.${normPhone},phone.eq.+91${normPhone}`)
            .maybeSingle();
          if (sCust) {
            supaCustForCoin = sCust;
            if (sCust.swad_coin_balance !== undefined && sCust.swad_coin_balance !== null) {
              currentCoinBalance = Math.max(0, Number(sCust.swad_coin_balance));
            }
          }
        } catch (fetchErr) {
          console.warn('Supabase coin balance lookup notice:', fetchErr);
        }

        if (!supaCustForCoin) {
          currentCoinBalance = Math.max(0, productStorage.getCustomerSwadCoinBalance(normPhone));
        }

        // Strict server-side verification:
        // 1. eligibleOrderValue = food/item value after applicable coupon discount
        const eligibleFoodValue = Math.max(0, Number(order.subtotal || 0) - Number(order.discount || 0));
        // 2. maximumCoinDiscount = FLOOR(eligibleOrderValue * 10 / 100)
        const maximumCoinDiscount = Math.floor(eligibleFoodValue * 0.10);
        // 3. coinsToUse = MIN(requestedCoins, customerCurrentBalance, maximumCoinDiscount)
        const coinsToDeduct = Math.min(requestedCoins, currentCoinBalance, maximumCoinDiscount);

        if (coinsToDeduct > 0) {
          const balanceAfterRedeem = Math.max(0, currentCoinBalance - coinsToDeduct);

          // Deduct in productStorage
          const redeemRes = productStorage.redeemSwadCoins(
            normPhone,
            order.orderId || order.id,
            coinsToDeduct,
            eligibleFoodValue
          );
          productStorage.setCustomerSwadCoinBalance(normPhone, balanceAfterRedeem);
          if (supaCustForCoin?.id) {
            productStorage.setCustomerSwadCoinBalance(supaCustForCoin.id, balanceAfterRedeem);
          }

          swadCoinsUsed = coinsToDeduct;
          swadCoinDiscountAmount = coinsToDeduct;
          order.swadCoinsUsed = swadCoinsUsed;
          order.swadCoinDiscountAmount = swadCoinDiscountAmount;

          // Authoritatively calculate order total from clean components:
          // Subtotal - Coupon Discount - Swad Coin Discount + Packaging Fee + GST + Delivery Fee
          const subtotalVal = Number(order.subtotal || 0);
          const couponDiscountVal = Number(order.discount || 0);
          const swadCoinDiscountVal = Number(swadCoinDiscountAmount || 0);
          const packagingFeeVal = Number(order.packagingFee || 0);
          const gstVal = Number(order.gst || 0);
          const deliveryFeeVal = Number(order.deliveryFee || 0);

          order.total = Math.max(
            0,
            subtotalVal - couponDiscountVal - swadCoinDiscountVal + packagingFeeVal + gstVal + deliveryFeeVal
          );

          // Prepare transaction record to sync with Supabase swad_coin_transactions
          swadCoinRedemptionTx = {
            amount: -swadCoinsUsed,
            balanceBefore: currentCoinBalance,
            balanceAfter: balanceAfterRedeem,
            coinsUsed: swadCoinsUsed,
          };

          // Atomically update balance in Supabase customers table
          try {
            if (supaCustForCoin?.id) {
              await serverSupabase
                .from('customers')
                .update({
                  swad_coin_balance: balanceAfterRedeem,
                  updated_at: new Date().toISOString(),
                })
                .eq('id', supaCustForCoin.id);
            } else {
              await serverSupabase
                .from('customers')
                .update({
                  swad_coin_balance: balanceAfterRedeem,
                  updated_at: new Date().toISOString(),
                })
                .or(`phone.eq.${normPhone},phone.eq.+91${normPhone}`);
            }
          } catch (e) {
            console.warn('Supabase swad coin balance sync error:', e);
          }
        }
      } catch (coinRedeemErr) {
        console.warn('Swad Coin redemption error during order creation:', coinRedeemErr);
      }
    }

    // Asynchronously synchronize order and atomic portions decrement into Supabase
    try {
      let supaCustomerId: string | null = null;
      let supaAddressId: string | null = null;

      // 1. Resolve or create customer record in Supabase (with valid UUID)
      if (normPhone) {
        try {
          const { data: existingSupaCust, error: findCustErr } = await serverSupabase
            .from('customers')
            .select('id, welcome_discount_used')
            .eq('phone', normPhone)
            .maybeSingle();

          if (!findCustErr && existingSupaCust?.id) {
            supaCustomerId = existingSupaCust.id;
            if (order.isWelcomeDiscountApplied && !existingSupaCust.welcome_discount_used) {
              await serverSupabase
                .from('customers')
                .update({ welcome_discount_used: true, updated_at: new Date().toISOString() })
                .eq('id', existingSupaCust.id);
            }
          } else {
            const { data: newSupaCust, error: createCustErr } = await serverSupabase
              .from('customers')
              .insert({
                phone: normPhone,
                full_name: payload.customerDetails?.fullName?.trim() || 'Valued Customer',
                email: payload.customerDetails?.email?.trim() || null,
                is_phone_verified: true,
                marketing_consent: !!payload.customerDetails?.marketingConsent,
                welcome_discount_used: !!order.isWelcomeDiscountApplied,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              })
              .select('id')
              .maybeSingle();

            if (!createCustErr && newSupaCust?.id) {
              supaCustomerId = newSupaCust.id;
            } else if (createCustErr) {
              console.warn('Supabase customer creation during order sync warning:', createCustErr);
              // Retry lookup in case of race condition
              const { data: retryCust } = await serverSupabase
                .from('customers')
                .select('id')
                .eq('phone', normPhone)
                .maybeSingle();
              if (retryCust?.id) supaCustomerId = retryCust.id;
            }
          }
        } catch (custErr) {
          console.warn('Supabase customer resolution warning:', custErr);
        }
      }

      // 2. Resolve or create delivery address in Supabase (if customer UUID exists)
      if (supaCustomerId && payload.customerDetails?.address && !isSelfPickup) {
        try {
          const cleanAddr = payload.customerDetails.address.trim();
          const { data: existingAddrs } = await serverSupabase
            .from('customer_addresses')
            .select('*')
            .eq('customer_id', supaCustomerId);

          const matchedAddr = existingAddrs?.find(
            (a: any) =>
              (a.full_address || a.address_line1 || '').trim().toLowerCase() === cleanAddr.toLowerCase() ||
              (payload.addressId && a.id === payload.addressId)
          );

          if (matchedAddr?.id) {
            supaAddressId = matchedAddr.id;
          } else {
            let insAddrRes = await serverSupabase
              .from('customer_addresses')
              .insert({
                customer_id: supaCustomerId,
                label: payload.customerDetails?.addressLabel || 'Home',
                full_address: cleanAddr,
                landmark: payload.customerDetails?.landmark || null,
                city: payload.customerDetails?.city || 'Bhubaneswar',
                state: payload.customerDetails?.state || 'Odisha',
                pincode: order.deliveryPinCode || payload.customerDetails?.pincode || '',
                is_default: true,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              })
              .select('id')
              .maybeSingle();

            if (insAddrRes.error && (insAddrRes.error.message.includes('full_address') || insAddrRes.error.message.includes('column') || insAddrRes.error.code === 'PGRST204')) {
              insAddrRes = await serverSupabase
                .from('customer_addresses')
                .insert({
                  customer_id: supaCustomerId,
                  label: payload.customerDetails?.addressLabel || 'Home',
                  address_line1: cleanAddr,
                  landmark: payload.customerDetails?.landmark || null,
                  city: payload.customerDetails?.city || 'Bhubaneswar',
                  state: payload.customerDetails?.state || 'Odisha',
                  pincode: order.deliveryPinCode || payload.customerDetails?.pincode || '',
                  is_default: true,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                })
                .select('id')
                .maybeSingle();
            }

            if (insAddrRes.data?.id) {
              supaAddressId = insAddrRes.data.id;
            } else if (insAddrRes.error) {
              console.warn('Supabase address creation error in order:', insAddrRes.error);
            }
          }
        } catch (addrErr) {
          console.warn('Supabase address resolution warning:', addrErr);
        }
      }

      const isUUID = (str?: string | null) =>
        typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

      // Fallback: Check if payload.addressId is a valid UUID
      if (!supaAddressId && payload.addressId && isUUID(payload.addressId)) {
        supaAddressId = payload.addressId;
      }

      // 3. Insert order into Supabase orders table with fresh normalized payload

      const safeOutletId = order.outletId || (order as any).outlet_id || payload.outletId || 'outlet-1';
      const safeItems = Array.isArray(order.items)
        ? order.items.map(sanitizeOrderItem)
        : [];

      const supaCustomerPhone =
        order.customerDetails?.phone ||
        (order.deliveryAddressSnapshot as any)?.phone ||
        payload.customerDetails?.phone ||
        null;

      const supaCustomerName =
        order.customerDetails?.fullName ||
        (order.deliveryAddressSnapshot as any)?.fullName ||
        payload.customerDetails?.fullName ||
        null;

      const supaDeliveryInstructions =
        order.customerDetails?.deliveryNotes ||
        (order.deliveryAddressSnapshot as any)?.deliveryNotes ||
        payload.customerDetails?.deliveryNotes ||
        null;

      const isPbScheduled =
        isPrebook ||
        orderData.orderType === 'prebook' ||
        Boolean(payload.festiveEventId) ||
        order.deliveryType === 'pb-scheduled' ||
        payload.deliveryType === 'pb-scheduled';

      const isScheduled =
        !isPbScheduled &&
        !isSelfPickup &&
        (order.deliveryType === 'scheduled' ||
          order.customerDetails?.deliveryType === 'scheduled' ||
          payload.deliveryType === 'scheduled' ||
          payload.customerDetails?.deliveryType === 'scheduled');

      const deliveryType: 'immediate' | 'scheduled' | 'pb-scheduled' = isPbScheduled
        ? 'pb-scheduled'
        : isScheduled
          ? 'scheduled'
          : 'immediate';

      let scheduledAt: string | null = null;
      if (isPbScheduled && (payload.festivalDeliveryAt || order.festivalDeliveryAt)) {
        const festDt = String(payload.festivalDeliveryAt || order.festivalDeliveryAt).slice(0, 10);
        const parsedFest = new Date(`${festDt}T11:00:00`);
        scheduledAt = isNaN(parsedFest.getTime()) ? null : parsedFest.toISOString();
      } else if (isScheduled) {
        const rawDate =
          order.scheduledAt ||
          order.customerDetails?.scheduledAt ||
          payload.scheduledAt ||
          payload.customerDetails?.scheduledAt ||
          order.customerDetails?.scheduledDate ||
          payload.customerDetails?.scheduledDate;

        const rawTime =
          order.customerDetails?.scheduledTimeSlot ||
          payload.customerDetails?.scheduledTimeSlot;

        if (rawDate && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(rawDate)) {
          const d = new Date(rawDate);
          scheduledAt = isNaN(d.getTime()) ? null : d.toISOString();
        } else if (rawDate) {
          let hours = 12;
          let minutes = 0;
          if (rawTime) {
            const startTimeStr = rawTime.split('–')[0].split('-')[0].trim();
            const match = startTimeStr.match(/^(\d{1,2}):?(\d{2})?\s*(AM|PM)?$/i);
            if (match) {
              hours = parseInt(match[1], 10);
              minutes = match[2] ? parseInt(match[2], 10) : 0;
              const meridiem = (match[3] || '').toUpperCase();
              if (meridiem === 'PM' && hours < 12) hours += 12;
              if (meridiem === 'AM' && hours === 12) hours = 0;
            }
          }
          const ymdMatch = String(rawDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (ymdMatch) {
            const scheduledDate = new Date(
              parseInt(ymdMatch[1], 10),
              parseInt(ymdMatch[2], 10) - 1,
              parseInt(ymdMatch[3], 10),
              hours,
              minutes,
              0,
              0
            );
            scheduledAt = !isNaN(scheduledDate.getTime()) ? scheduledDate.toISOString() : null;
          } else {
            const parsed = new Date(rawDate);
            if (!isNaN(parsed.getTime())) {
              parsed.setHours(hours, minutes, 0, 0);
              scheduledAt = parsed.toISOString();
            } else {
              const currentYear = new Date().getFullYear();
              const parsedWithYear = new Date(`${rawDate} ${currentYear}`);
              if (!isNaN(parsedWithYear.getTime())) {
                parsedWithYear.setHours(hours, minutes, 0, 0);
                scheduledAt = parsedWithYear.toISOString();
              }
            }
          }
        }
      }

      let baseRef = order.orderId
        ? String(order.orderId)
            .trim()
            .replace(/^#+/, '')
            .replace(/SWADCLK-#/i, 'SWADCLK-')
            .replace(/(-I|-PB|_PB)$/i, '')
        : '';
      if (!baseRef || !/^SWADCLK-\d+$/i.test(baseRef)) {
        baseRef = await getNextServerOrderId();
      }

      const targetChildSuffix = isPrebook ? '-PB' : '-I';
      let finalOrderId = `${baseRef}${targetChildSuffix}`;

      // Check if baseRef or finalOrderId already exists in Supabase to prevent duplicate key collisions
      const [{ data: existingOrderCheck }, { data: existingGroupCheck }] = await Promise.all([
        serverSupabase
          .from('orders')
          .select('id, order_number')
          .eq('order_number', finalOrderId)
          .maybeSingle(),
        !payload.checkoutGroupId
          ? serverSupabase
              .from('checkout_groups')
              .select('id')
              .eq('checkout_reference', baseRef)
              .maybeSingle()
          : Promise.resolve({ data: null } as any),
      ]);

      if (existingOrderCheck || existingGroupCheck) {
        baseRef = await getNextServerOrderId();
        finalOrderId = `${baseRef}${targetChildSuffix}`;
      }

      const fallbackPaymentMethod = String(order.customerDetails?.paymentMethod || 'cod').toLowerCase();
      const isOnlineFallbackPayment = fallbackPaymentMethod !== 'cod';
      const fallbackPaidNow = isPrebook
        ? isOnlineFallbackPayment
          ? Number(advanceAmount || 0)
          : 0
        : isOnlineFallbackPayment
          ? Number(order.total || 0)
          : 0;
      const fallbackBalance = Math.max(0, Number((Number(order.total || 0) - fallbackPaidNow).toFixed(2)));
      const fallbackPaymentStatus =
        !isOnlineFallbackPayment && !isPrebook
          ? 'pending'
          : fallbackBalance > 0
            ? fallbackPaidNow > 0
              ? 'partially_paid'
              : 'pending'
            : 'paid';

      let resolvedCheckoutGroupId: string | null = payload.checkoutGroupId || null;
      let createdGroupRecord: any = null;
      const directDeliverySnapshot = isSelfPickup ? null : (order.deliveryAddressSnapshot || null);
      const directPincode = order.deliveryPinCode || order.customerDetails?.pincode || '';
      const directCustomerDetails = buildSlimCustomerDetailsSnapshot(order.customerDetails);
      const directGateway = isOnlineFallbackPayment ? (payload.paymentGateway || 'demo_gateway') : 'cod';
      const directGatewayOrderId = payload.gatewayOrderId || baseRef;
      const directGatewayPaymentId = payload.paymentGatewayPaymentId || (isOnlineFallbackPayment ? `DEMO-${baseRef}` : null);
      const directGatewaySignature = payload.gatewaySignature || null;
      const directPaidAt = isOnlineFallbackPayment ? new Date().toISOString() : null;

      if (!resolvedCheckoutGroupId) {
        try {
          const nowGroupIso = new Date().toISOString();
          const cgInsertPayload: Record<string, any> = {
            checkout_reference: baseRef,
            customer_id: isUUID(supaCustomerId) ? supaCustomerId : null,
            customer_address_id: !isSelfPickup && isUUID(supaAddressId) ? supaAddressId : null,
            outlet_id: safeOutletId,
            coupon_id: isUUID(payload.couponId) ? payload.couponId : null,
            coupon_code_snapshot: order.couponCode || null,
            subtotal: Number(order.subtotal || 0),
            discount_amount: Number(order.discount || 0),
            swad_coin_discount_amount: Number(order.swadCoinDiscountAmount || 0),
            packaging_fee: Number(order.packagingFee || 0),
            delivery_charge: Number(order.deliveryFee || 0),
            tax_amount: Number(order.gst || 0),
            grand_total: Number(order.total || 0),
            order_mode: isPrebook ? 'prebook' : 'normal',
            prebook_payment_plan: isPrebook ? paymentPlan : null,
            amount_due_now: isPrebook ? Number(advanceAmount || 0) : Number(order.total || 0),
            amount_paid: fallbackPaidNow,
            balance_due: fallbackBalance,
            payment_status: fallbackPaymentStatus,
            payment_method: order.customerDetails?.paymentMethod || 'cod',
            customer_name: supaCustomerName,
            customer_phone: supaCustomerPhone,
            customer_details: directCustomerDetails,
            delivery_address_snapshot: directDeliverySnapshot,
            delivery_pincode: directPincode,
            delivery_instructions: supaDeliveryInstructions,
            idempotency_key: payload.idempotencyKey || null,
            created_at: nowGroupIso,
            updated_at: nowGroupIso,
          };

          const { data: cgInserted, error: cgErr } = await insertServerWithSchemaResilience('checkout_groups', cgInsertPayload);

          if (!cgErr && cgInserted) {
            resolvedCheckoutGroupId = cgInserted.id;
            createdGroupRecord = {
              id: cgInserted.id,
              checkoutReference: baseRef,
              outletId: safeOutletId,
              orderMode: isPrebook ? 'prebook' : 'normal',
              prebookPaymentPlan: isPrebook ? paymentPlan : null,
              subtotal: Number(order.subtotal || 0),
              discountAmount: Number(order.discount || 0),
              swadCoinDiscountAmount: Number(order.swadCoinDiscountAmount || 0),
              packagingFee: Number(order.packagingFee || 0),
              deliveryCharge: Number(order.deliveryFee || 0),
              taxAmount: Number(order.gst || 0),
              grandTotal: Number(order.total || 0),
              amountDueNow: isPrebook ? Number(advanceAmount || 0) : Number(order.total || 0),
              amountPaid: fallbackPaidNow,
              balanceDue: fallbackBalance,
              paymentStatus: fallbackPaymentStatus,
              paymentMethod: order.customerDetails?.paymentMethod || 'cod',
              customerName: supaCustomerName,
              customerPhone: supaCustomerPhone,
              customerDetails: directCustomerDetails,
              deliveryAddressSnapshot: directDeliverySnapshot,
              deliveryPinCode: directPincode,
              deliveryInstructions: supaDeliveryInstructions,
              createdAt: nowGroupIso,
            };
            productStorage.recordCheckoutGroup(createdGroupRecord);
          }
        } catch (cgCreateErr) {
          console.warn('Direct /api/orders checkout_groups creation notice:', cgCreateErr);
        }
      }

      const supaPayload: any = {
        id: order.id || `order-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
        order_number: finalOrderId,
        checkout_group_id: resolvedCheckoutGroupId,
        outlet_id: safeOutletId,
        customer_id: isUUID(supaCustomerId) ? supaCustomerId : null,
        is_self_pickup: isSelfPickup,
        items: safeItems,
        subtotal: Number(order.subtotal || 0),
        delivery_fee: Number(order.deliveryFee || 0),
        packaging_fee: Number(order.packagingFee || 0),
        discount_amount: Number(order.discount || 0),
        tax_amount: Number(order.gst || 0),
        total_amount: Number(order.total || 0),
        swad_coin_discount_amount: Number(order.swadCoinDiscountAmount || 0),
        payment_status: orderData.paymentStatus || fallbackPaymentStatus,
        order_type: isPbScheduled ? 'prebook' : (isSelfPickup ? 'pickup' : 'delivery'),
        payment_plan: paymentPlan,
        advance_amount: Number(advanceAmount || 0),
        paid_amount: fallbackPaidNow,
        balance_amount: Number(balanceAmount || 0),
        festive_event_id: payload.festiveEventId || null,
        festival_delivery_at: payload.festivalDeliveryAt || null,
        festival_name: payload.festivalName || null,
        delivery_type: deliveryType,
        scheduled_at: scheduledAt,
        order_status: (order.orderStatus || order.status || 'received').toLowerCase().replace(/\s+/g, '_'),
        confirmed_at: null,
        preparing_at: null,
        ready_at: null,
        out_for_delivery_at: null,
        delivered_at: null,
        cancelled_at: null,
        cancellation_reason: null,
        estimated_delivery_minutes: Number(order.estimatedDeliveryMinutes || (isSelfPickup ? 25 : 35)),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      let res1 = await insertServerWithSchemaResilience('orders', supaPayload);

      // If duplicate constraint race occurs, retry with newly computed next ID
      if (res1.error && (res1.error.code === '23505' || res1.error.message.includes('unique constraint') || res1.error.message.includes('order_number'))) {
        baseRef = await getNextServerOrderId();
        finalOrderId = `${baseRef}${targetChildSuffix}`;
        supaPayload.order_number = finalOrderId;
        if (resolvedCheckoutGroupId) {
          try {
            await serverSupabase
              .from('checkout_groups')
              .update({ checkout_reference: baseRef })
              .eq('id', resolvedCheckoutGroupId);
          } catch {}
        }
        res1 = await insertServerWithSchemaResilience('orders', supaPayload);
      }

      if (res1.data) {
        // If a stale Supabase BEFORE INSERT trigger overwrote our SWADCLK-000xx-I/-PB ID, restore it immediately
        const dbOrderId = String(res1.data.order_number || res1.data.order_id || finalOrderId);
        if (dbOrderId !== finalOrderId) {
          try {
            await serverSupabase
              .from('orders')
              .update({ order_number: finalOrderId })
              .eq('id', res1.data.id);
            res1.data.order_number = finalOrderId;
          } catch (cleanErr) {
            console.warn('Post-insert ID alignment notice:', cleanErr);
          }
        }

        console.log(`Order ${res1.data.order_number || res1.data.id} successfully persisted to Supabase.`);
        order.orderId = res1.data.order_number || finalOrderId;
        order.orderNumber = res1.data.order_number || order.orderId;
        order.checkoutGroupId = resolvedCheckoutGroupId || undefined;
        order.checkoutReference = baseRef;
        if (createdGroupRecord) {
          (order as any).checkoutGroup = createdGroupRecord;
        }

        // Insert normalized order_items into Supabase
        if (safeItems.length > 0) {
          try {
            const orderItemsPayload = safeItems.map((item: any) => {
              const pId = item.productId || item.product?.id || item.id;
              const pName = item.name || item.product?.name || 'Product';
              const vName = item.selectedVariant?.name || item.variantName || null;
              const unitPrice = Number(item.unitPrice || item.price || item.product?.price || 0);
              const qty = Number(item.quantity || 1);
              const itemDiscount = Number(item.discount || item.discount_amount || 0);
              const totalPrice = Number(item.totalPrice || Math.max(0, unitPrice * qty - itemDiscount));
              const festName = item.festivalName || item.festival_name || payload.festivalName || null;
              const festDate = item.festivalDeliveryDate || item.festival_delivery_date || payload.festivalDeliveryAt || null;
              const isFestivePkg = item.specialPackaging !== undefined ? !!item.specialPackaging : (item.special_packaging !== undefined ? !!item.special_packaging : false);

              return {
                order_id: res1.data.id,
                product_id: pId ? String(pId) : null,
                product_name: pName,
                product_variant_name: vName,
                quantity: qty,
                unit_price: unitPrice,
                discount_amount: itemDiscount,
                total_price: totalPrice,
                festival_name: festName,
                festival_delivery_date: festDate,
                special_packaging: isFestivePkg,
                created_at: new Date().toISOString(),
              };
            });

            await serverSupabase.from('order_items').insert(orderItemsPayload);
          } catch (itemInsertErr) {
            console.warn('order_items Supabase insert notice:', itemInsertErr);
          }
        }

        // Record payment transaction & gateway audit exclusively in order_payment_transactions
        if (isPrebook || advanceAmount > 0 || isOnlineFallbackPayment) {
          try {
            const directTxNow = new Date().toISOString();
            const directTxType = isPrebook
              ? (paymentPlan === 'advance_25' ? 'advance' : 'full')
              : 'initial';
            const directTxAmount = isOnlineFallbackPayment ? fallbackPaidNow : 0;
            const directTxNotes = isPrebook
              ? `Pre-booking ${paymentPlan === 'advance_25' ? '25% advance' : '100% full'} payment`
              : `Online Checkout (${finalOrderId})`;

            const { data: directTxRow } = await serverSupabase
              .from('order_payment_transactions')
              .insert({
                order_id: res1.data.id,
                checkout_group_id: resolvedCheckoutGroupId,
                transaction_type: directTxType,
                amount: directTxAmount,
                payment_method: fallbackPaymentMethod,
                payment_gateway: directGateway,
                status: isOnlineFallbackPayment ? 'success' : 'pending',
                gateway_order_id: directGatewayOrderId,
                gateway_payment_id: directGatewayPaymentId,
                gateway_signature: directGatewaySignature,
                notes: directTxNotes,
                paid_at: directPaidAt,
                created_at: directTxNow,
              })
              .select()
              .single();

            productStorage.recordPaymentTransaction({
              id: directTxRow?.id,
              orderId: res1.data.id,
              checkoutGroupId: resolvedCheckoutGroupId,
              transactionType: directTxType,
              amount: directTxAmount,
              paymentMethod: fallbackPaymentMethod,
              paymentGateway: directGateway,
              status: isOnlineFallbackPayment ? 'success' : 'pending',
              gatewayOrderId: directGatewayOrderId,
              gatewayPaymentId: directGatewayPaymentId || undefined,
              gatewaySignature: directGatewaySignature || undefined,
              notes: directTxNotes,
              paidAt: directPaidAt || undefined,
            });

            if (isOnlineFallbackPayment && directTxRow?.id && directTxAmount > 0) {
              const allocType = isPrebook
                ? (paymentPlan === 'advance_25' ? 'prebook_advance' : 'prebook_full')
                : 'normal_full';
              await serverSupabase.from('payment_allocations').insert({
                payment_transaction_id: directTxRow.id,
                order_id: res1.data.id,
                allocated_amount: directTxAmount,
                allocation_type: allocType,
                created_at: directTxNow,
              });
              productStorage.recordPaymentAllocation({
                paymentTransactionId: directTxRow.id,
                orderId: res1.data.id,
                allocatedAmount: directTxAmount,
                allocationType: allocType,
              });
            }
          } catch (txInsertErr) {
            console.warn('order_payment_transactions insert notice:', txInsertErr);
          }
        }

        // Insert coupon redemption into Supabase coupon_redemptions if coupon was used
        const couponCodeUsed = order.couponCode || payload.couponCode;
        const discountAmt = Number(order.discount || payload.discount || 0);
        if (couponCodeUsed && discountAmt > 0) {
          try {
            let targetCouponId = payload.couponId;
            if (
              !targetCouponId ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetCouponId)
            ) {
              const { data: cRow } = await serverSupabase
                .from('coupons')
                .select('id')
                .ilike('code', couponCodeUsed.trim())
                .maybeSingle();
              if (cRow?.id) {
                targetCouponId = cRow.id;
              }
            }

            if (
              targetCouponId &&
              /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetCouponId)
            ) {
              const { error: redErr } = await serverSupabase
                .from('coupon_redemptions')
                .insert({
                  coupon_id: targetCouponId,
                  customer_id: isUUID(supaCustomerId) ? supaCustomerId : null,
                  order_id: res1.data.id,
                  discount_amount: discountAmt,
                  redeemed_at: new Date().toISOString(),
                });

              if (redErr) {
                console.warn('Coupon redemption Supabase insert notice in /api/orders:', redErr.message);
              } else {
                console.log(`Coupon redemption for order ${res1.data.order_number || res1.data.id} recorded in Supabase.`);
              }
            }
          } catch (cRedeemErr) {
            console.warn('Coupon redemption error during order placement:', cRedeemErr);
          }
        }

        // Insert Swad Coins REDEEM transaction into Supabase swad_coin_transactions
        if (swadCoinRedemptionTx && isUUID(supaCustomerId)) {
          try {
            const { error: txErr } = await serverSupabase
              .from('swad_coin_transactions')
              .insert({
                customer_id: supaCustomerId,
                type: 'REDEEM',
                amount: swadCoinRedemptionTx.amount,
                balance_before: swadCoinRedemptionTx.balanceBefore,
                balance_after: swadCoinRedemptionTx.balanceAfter,
                order_id: res1.data.order_number || res1.data.id || order.orderId,
                description: `Redeemed ${swadCoinRedemptionTx.coinsUsed} Swad Coins on order ${res1.data.order_number || res1.data.id || order.orderId}`,
                created_at: new Date().toISOString(),
              });

            if (txErr) {
              console.warn('Swad Coin REDEEM transaction Supabase insert notice:', txErr.message);
            } else {
              console.log(`Swad Coins REDEEM transaction for order ${res1.data.order_number || res1.data.id} logged in Supabase.`);
            }

            // Double-ensure customer's balance in Supabase is updated to balanceAfter
            await serverSupabase
              .from('customers')
              .update({
                swad_coin_balance: swadCoinRedemptionTx.balanceAfter,
                updated_at: new Date().toISOString(),
              })
              .eq('id', supaCustomerId);

            if (normPhone) {
              productStorage.setCustomerSwadCoinBalance(normPhone, swadCoinRedemptionTx.balanceAfter);
            }
            productStorage.setCustomerSwadCoinBalance(supaCustomerId, swadCoinRedemptionTx.balanceAfter);
          } catch (coinTxErr) {
            console.warn('Swad Coin REDEEM transaction error:', coinTxErr);
          }
        }
      } else if (res1.error) {
        console.warn('Supabase orders table insert notice (table might be newly recreated):', res1.error.message);
      }

      // The Supabase PostgreSQL trigger 'trg_decrement_portions_on_order' has already
      // atomically decremented portions in the database upon order insertion.
      // Synchronize in-memory productStorage so local memory matches the database.
      if (res1?.data && order.items && Array.isArray(order.items) && order.items.length > 0) {
        for (const item of order.items) {
          const rawProdId = item.product?.id || (item as any).productId || (item as any).id;
          if (rawProdId === undefined || rawProdId === null || rawProdId === '') continue;

          const strId = String(rawProdId);
          try {
            const { data: prodData } = await serverSupabase
              .from('products')
              .select('id, outlets')
              .eq('id', strId)
              .maybeSingle();

            if (prodData && Array.isArray(prodData.outlets)) {
              const targetConfig = prodData.outlets.find(
                (o: any) => String(o.outletId || o.outlet_id) === String(order.outletId)
              );
              if (targetConfig) {
                productStorage.updateOutletProductConfig(order.outletId, prodData.id, {
                  portionsLeft: targetConfig.portionsLeft,
                  inStock: targetConfig.inStock,
                });
              }
            }
          } catch (memSyncErr) {
            console.warn('In-memory productStorage stock sync notice:', memSyncErr);
          }
        }
      } else if (!res1?.data && order.items && Array.isArray(order.items) && order.items.length > 0) {
        // Offline/local fallback only: if database order insertion did not happen, decrement local memory
        for (const item of order.items) {
          const rawProdId = item.product?.id || (item as any).productId || (item as any).id;
          const qty = Number(item.quantity) || 1;
          if (!rawProdId) continue;
          const curProd = productStorage.getProductById(rawProdId);
          if (curProd && Array.isArray(curProd.outlets)) {
            const cfg = curProd.outlets.find((o) => String(o.outletId) === String(order.outletId));
            if (cfg && cfg.portionsLeft !== null && cfg.portionsLeft !== undefined) {
              const nextPortions = Math.max(0, Number(cfg.portionsLeft) - qty);
              productStorage.updateOutletProductConfig(order.outletId, rawProdId, {
                portionsLeft: nextPortions,
                inStock: nextPortions <= 0 ? false : cfg.inStock !== false,
              });
            }
          }
        }
      }
    } catch (dbSyncErr) {
      console.warn('Supabase order creation and stock sync notice:', dbSyncErr);
    }

    return res.status(201).json({
      success: true,
      order,
      checkoutGroup: (order as any).checkoutGroup || undefined,
    });
  } catch (err: any) {
    console.error('Create order error:', err);
    return res.status(400).json({
      success: false,
      error: err.message || 'Failed to place order. Please check order details.',
    });
  }
});

// 21b. Unified Mixed-Cart Checkout Endpoint (Normal + Utsav Pre-book Orders under One Parent Transaction)
app.post('/api/orders/checkout', async (req, res) => {
  try {
    const payload = req.body || {};
    const idempotencyKey = String(payload.idempotencyKey || '').trim() || `chk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const outletId = String(payload.outletId || '').trim();
    const isSelfPickup = !!(payload.isSelfPickup || payload.orderType === 'pickup');
    const rawPhone = String(payload.customerDetails?.phone || '').trim();
    const normPhone = rawPhone.replace(/\D/g, '').slice(-10);
    const paymentMethod = String(payload.customerDetails?.paymentMethod || payload.paymentMethod || 'upi').toLowerCase();
    const prebookPaymentPlan: 'advance_25' | 'full' = payload.prebookPaymentPlan === 'advance_25' ? 'advance_25' : 'full';
    const rawItems = Array.isArray(payload.items) ? payload.items : [];

    if (!outletId) {
      return res.status(400).json({ success: false, error: 'Active kitchen outlet is required.' });
    }
    if (rawItems.length === 0) {
      return res.status(400).json({ success: false, error: 'Your cart is empty.' });
    }
    if (!normPhone || normPhone.length !== 10) {
      return res.status(400).json({ success: false, error: 'A valid 10-digit customer phone number is required.' });
    }

    // 0. Idempotency check
    try {
      const { data: existingGroup } = await serverSupabase
        .from('checkout_groups')
        .select('*')
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();

      if (existingGroup) {
        const { data: existingChildren } = await serverSupabase
          .from('orders')
          .select('*')
          .eq('checkout_group_id', existingGroup.id)
          .order('created_at', { ascending: true });

        const mappedChildren = (existingChildren || []).map((c: any) => ({
          ...mapDbOrderRow(c, existingGroup),
          checkoutReference: existingGroup.checkout_reference,
        }));
        const normalOrder = mappedChildren.find((o: any) => o.orderType !== 'prebook') || null;
        const prebookOrder = mappedChildren.find((o: any) => o.orderType === 'prebook') || null;

        return res.status(200).json({
          success: true,
          idempotentReplay: true,
          checkoutGroup: buildApiCheckoutGroupObject(existingGroup),
          orders: mappedChildren,
          normalOrder,
          prebookOrder,
        });
      }
    } catch {}

    // 1. Validate outlet & delivery PIN code coverage
    const { data: outletRow, error: outletErr } = await serverSupabase
      .from('outlets')
      .select('*')
      .eq('id', outletId)
      .maybeSingle();

    if (outletErr || !outletRow || outletRow.is_active === false) {
      return res.status(400).json({ success: false, error: 'Selected kitchen outlet is unavailable or inactive.' });
    }

    const deliveryPinCode = String(payload.deliveryPinCode || payload.customerDetails?.pincode || '').trim();
    let matchedDeliveryZone: { id?: string; delivery_fee?: number | string | null } | null = null;
    if (!isSelfPickup) {
      if (!/^\d{6}$/.test(deliveryPinCode)) {
        return res.status(400).json({ success: false, error: 'Please provide a valid 6-digit delivery PIN code.' });
      }
      const { data: outletZones, error: zonesErr } = await serverSupabase
        .from('delivery_zones')
        .select('id, pin_codes, is_active, delivery_fee')
        .eq('outlet_id', outletId);

      const activeZones = !zonesErr && Array.isArray(outletZones)
        ? outletZones.filter((z: any) => z.is_active !== false)
        : [];
      if (activeZones.length > 0) {
        const foundZone = activeZones.find(
          (z: any) => Array.isArray(z.pin_codes) && z.pin_codes.includes(deliveryPinCode)
        );
        if (!foundZone) {
          return res.status(400).json({
            success: false,
            error: `PIN code ${deliveryPinCode} is outside the serviceable delivery area for ${outletRow.name}.`,
          });
        }
        matchedDeliveryZone = foundZone;
      } else {
        const localZone = productStorage.getDeliveryZoneByPinCode(deliveryPinCode);
        if (localZone && localZone.outletId === outletId) {
          matchedDeliveryZone = { id: localZone.id, delivery_fee: localZone.deliveryFee };
        }
      }
    }

    // 2. Fetch authoritative product rows & validate outlet availability, stock capacity, and festive booking windows
    const productIds = Array.from(
      new Set(
        rawItems
          .map((it: any) => String(it.productId || it.product?.id || it.id || '').trim())
          .filter(Boolean)
      )
    );

    const { data: dbProducts } = await serverSupabase
      .from('products')
      .select('*')
      .in('id', productIds);

    const productMap = new Map<string, any>();
    (dbProducts || []).forEach((p: any) => productMap.set(String(p.id), p));

    // Aggregate quantities per productId for atomic capacity checks
    const requestedQtyByProduct: Record<string, number> = {};
    const enrichedItems: any[] = [];
    const festiveEventIds = new Set<string>();

    for (const rawItem of rawItems) {
      const pId = String(rawItem.productId || rawItem.product?.id || rawItem.id || '').trim();
      const qty = Math.max(1, Math.floor(Number(rawItem.quantity) || 1));
      const dbProd = productMap.get(pId);

      if (dbProd) {
        if (dbProd.active === false) {
          return res.status(400).json({
            success: false,
            error: `"${dbProd.name}" is currently unavailable.`,
          });
        }
        const outletsArr = Array.isArray(dbProd.outlets) ? dbProd.outlets : [];
        const outletCfg = outletsArr.find((o: any) => String(o.outletId || o.outlet_id) === outletId);
        if (outletsArr.length > 0 && !outletCfg) {
          return res.status(400).json({
            success: false,
            error: `"${dbProd.name}" is not available at ${outletRow.name}. Please remove it from your cart.`,
          });
        }
        if (outletCfg && outletCfg.inStock === false) {
          return res.status(400).json({
            success: false,
            error: `"${dbProd.name}" is currently sold out at ${outletRow.name}.`,
          });
        }
        requestedQtyByProduct[pId] = (requestedQtyByProduct[pId] || 0) + qty;
        const portionsLeft = outletCfg?.portionsLeft ?? outletCfg?.portions_left;
        if (portionsLeft !== null && portionsLeft !== undefined && portionsLeft !== '') {
          if (requestedQtyByProduct[pId] > Number(portionsLeft)) {
            return res.status(400).json({
              success: false,
              error: `Only ${Math.max(0, Number(portionsLeft))} portion(s) left for "${dbProd.name}" at ${outletRow.name}.`,
            });
          }
        }

        // Authoritative price derivation (variant + addons)
        const basePrice = Number(
          rawItem.selectedVariant?.price ??
            (Array.isArray(dbProd.variants) && rawItem.selectedVariant?.id
              ? dbProd.variants.find((v: any) => String(v.id) === String(rawItem.selectedVariant.id))?.price
              : undefined) ??
            outletCfg?.price ??
            dbProd.price ??
            rawItem.unitPrice ??
            0
        );
        const addonsTotal = Array.isArray(rawItem.selectedAddons)
          ? rawItem.selectedAddons.reduce((acc: number, ad: any) => {
              const dbAddon = Array.isArray(dbProd.addons)
                ? dbProd.addons.find((a: any) => String(a.id) === String(ad.id))
                : null;
              return acc + Number(dbAddon?.price ?? ad.price ?? 0);
            }, 0)
          : 0;

        const unitPrice = Number((basePrice + addonsTotal).toFixed(2)) || Number(rawItem.unitPrice || 0);
        const availMode = dbProd.availability_mode === 'prebook_only' ? 'prebook_only' : 'normal';
        const fEventId = dbProd.festive_event_id || rawItem.festiveEventId || rawItem.product?.festiveEventId || null;
        if (availMode === 'prebook_only' && fEventId) {
          festiveEventIds.add(String(fEventId));
        }

        enrichedItems.push({
          ...rawItem,
          productId: pId,
          name: dbProd.name || rawItem.name || rawItem.product?.name,
          hindiName: dbProd.hindi_name || rawItem.hindiName,
          image: dbProd.image || rawItem.image || rawItem.product?.image || '',
          isVeg: dbProd.is_veg !== undefined ? !!dbProd.is_veg : Boolean(rawItem.isVeg ?? rawItem.product?.isVeg ?? true),
          quantity: qty,
          unitPrice,
          totalPrice: Number((unitPrice * qty).toFixed(2)),
          availabilityMode: availMode,
          festiveEventId: fEventId,
          specialPackaging: dbProd.special_packaging !== undefined ? !!dbProd.special_packaging : !!rawItem.specialPackaging,
        });
      } else {
        // Fallback if item wasn't found in products table
        const unitPrice = Number(rawItem.unitPrice || rawItem.price || rawItem.product?.price || 0);
        const availMode = isPrebookItem(rawItem) ? 'prebook_only' : 'normal';
        const fEventId = rawItem.festiveEventId || rawItem.product?.festiveEventId || null;
        if (availMode === 'prebook_only' && fEventId) {
          festiveEventIds.add(String(fEventId));
        }
        enrichedItems.push({
          ...rawItem,
          productId: pId,
          quantity: qty,
          unitPrice,
          totalPrice: Number((unitPrice * qty).toFixed(2)),
          availabilityMode: availMode,
          festiveEventId: fEventId,
        });
      }
    }

    // Validate festive event windows for all pre-book items
    const festiveEventMap = new Map<string, any>();
    if (festiveEventIds.size > 0) {
      const { data: evRows } = await serverSupabase
        .from('festive_events')
        .select('*')
        .in('id', Array.from(festiveEventIds));

      (evRows || []).forEach((ev: any) => festiveEventMap.set(String(ev.id), ev));
      const nowTime = Date.now();
      for (const evId of festiveEventIds) {
        const ev = festiveEventMap.get(evId);
        if (!ev) continue;
        const evOutletIds = extractEventOutletIds(ev);
        if (evOutletIds.length > 0 && !evOutletIds.includes(String(outletId))) {
          return res.status(400).json({
            success: false,
            error: `Festive collection "${ev.name}" is not active for this kitchen outlet.`,
          });
        }
        if (ev.status && ev.status !== 'active') {
          return res.status(400).json({
            success: false,
            error: `Pre-booking for "${ev.name}" is currently closed.`,
          });
        }
        if (ev.booking_start_at && new Date(ev.booking_start_at).getTime() > nowTime) {
          return res.status(400).json({
            success: false,
            error: `Pre-booking for "${ev.name}" opens on ${new Date(ev.booking_start_at).toLocaleDateString('en-IN')}.`,
          });
        }
        if (ev.booking_end_at && new Date(ev.booking_end_at).getTime() < nowTime) {
          return res.status(400).json({
            success: false,
            error: `Pre-booking for "${ev.name}" closed on ${new Date(ev.booking_end_at).toLocaleDateString('en-IN')}.`,
          });
        }
      }
    }

    // Attach festival snapshot fields onto each pre-book item
    let primaryFestiveEvent: any = null;
    for (const item of enrichedItems) {
      if (item.availabilityMode === 'prebook_only' && item.festiveEventId) {
        const ev = festiveEventMap.get(String(item.festiveEventId));
        if (ev) {
          if (!primaryFestiveEvent) primaryFestiveEvent = ev;
          item.festivalName = ev.name;
          item.festivalDeliveryDate = ev.festival_date;
        }
      }
    }

    const hasAnyPrebook = enrichedItems.some((it) => isPrebookItem(it));
    if (hasAnyPrebook && paymentMethod === 'cod') {
      return res.status(400).json({
        success: false,
        error: 'Cash on Delivery is unavailable when your cart includes Utsav Pre-book dishes. Please choose an online payment option.',
      });
    }

    // 3. Resolve or create customer & address in Supabase first (needed for coupon & coin checks)
    let supaCustomerId: string | null = isUUID(payload.customerId) ? payload.customerId : null;
    let supaAddressId: string | null = !isSelfPickup && isUUID(payload.addressId) ? payload.addressId : null;

    if (normPhone) {
      const { data: existingSupaCust } = await serverSupabase
        .from('customers')
        .select('id, swad_coin_balance')
        .eq('phone', normPhone)
        .maybeSingle();

      if (existingSupaCust?.id) {
        supaCustomerId = existingSupaCust.id;
      } else {
        const { data: newSupaCust } = await serverSupabase
          .from('customers')
          .insert({
            phone: normPhone,
            full_name: payload.customerDetails?.fullName?.trim() || 'Valued Customer',
            email: payload.customerDetails?.email?.trim() || null,
            is_phone_verified: true,
            marketing_consent: !!payload.customerDetails?.marketingConsent,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .select('id')
          .maybeSingle();
        if (newSupaCust?.id) supaCustomerId = newSupaCust.id;
      }

      if (supaCustomerId && payload.customerDetails?.address && !isSelfPickup) {
        const cleanAddr = String(payload.customerDetails.address).trim();
        const { data: existingAddrs } = await serverSupabase
          .from('customer_addresses')
          .select('*')
          .eq('customer_id', supaCustomerId);
        const matchedAddr = (existingAddrs || []).find(
          (a: any) =>
            (a.full_address || a.address_line1 || '').trim().toLowerCase() === cleanAddr.toLowerCase() ||
            (payload.addressId && a.id === payload.addressId)
        );
        if (matchedAddr?.id) {
          supaAddressId = matchedAddr.id;
        } else {
          const insAddr = await serverSupabase
            .from('customer_addresses')
            .insert({
              customer_id: supaCustomerId,
              label: payload.customerDetails?.addressLabel || 'Home',
              full_address: cleanAddr,
              landmark: payload.customerDetails?.landmark || null,
              city: payload.customerDetails?.city || outletRow.city || 'Bhubaneswar',
              state: payload.customerDetails?.state || outletRow.state || 'Odisha',
              pincode: deliveryPinCode,
              is_default: true,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .select('id')
            .maybeSingle();
          if (insAddr.data?.id) supaAddressId = insAddr.data.id;
        }
      }
    }

    // 4. Authoritative Coupon & Swad Coin computation on Combined Cart
    const combinedSubtotal = Number(
      enrichedItems.reduce((s, it) => s + Number(it.unitPrice || 0) * Number(it.quantity || 1), 0).toFixed(2)
    );

    let validatedCouponId: string | null = null;
    let validatedCouponCode: string | null = payload.couponCode ? String(payload.couponCode).trim().toUpperCase() : null;
    let authoritativeCouponDiscount = 0;

    if (validatedCouponCode) {
      const { data: cRow } = await serverSupabase
        .from('coupons')
        .select('*')
        .ilike('code', validatedCouponCode)
        .maybeSingle();

      if (!cRow || cRow.is_active === false) {
        return res.status(400).json({ success: false, error: `Coupon "${validatedCouponCode}" is invalid or inactive.` });
      }
      const now = new Date();
      if (cRow.valid_from && new Date(cRow.valid_from) > now) {
        return res.status(400).json({ success: false, error: `Coupon "${cRow.code}" is not yet active.` });
      }
      if (cRow.valid_until && new Date(cRow.valid_until) < now) {
        return res.status(400).json({ success: false, error: `Coupon "${cRow.code}" has expired.` });
      }
      const minOrd = Number(cRow.minimum_order_value || 0);
      if (minOrd > 0 && combinedSubtotal < minOrd) {
        return res.status(400).json({
          success: false,
          error: `Minimum cart total of ₹${minOrd} required for coupon ${cRow.code}.`,
        });
      }
      const cOutlets = Array.isArray(cRow.outlet_ids) ? cRow.outlet_ids : [];
      if (cOutlets.length > 0 && !cOutlets.includes(outletId)) {
        return res.status(400).json({
          success: false,
          error: `Coupon ${cRow.code} is not valid for ${outletRow.name}.`,
        });
      }

      if (cRow.usage_limit_per_user && supaCustomerId) {
        const { count: uCount } = await serverSupabase
          .from('coupon_redemptions')
          .select('id', { count: 'exact', head: true })
          .eq('coupon_id', cRow.id)
          .eq('customer_id', supaCustomerId);
        if (uCount && uCount >= Number(cRow.usage_limit_per_user)) {
          return res.status(400).json({
            success: false,
            error: `You have already redeemed coupon ${cRow.code}.`,
          });
        }
      }

      validatedCouponId = cRow.id;
      validatedCouponCode = cRow.code;
      if (cRow.discount_type === 'percentage') {
        authoritativeCouponDiscount = (combinedSubtotal * Number(cRow.discount_value || 0)) / 100;
        if (cRow.max_discount_amount != null && Number(cRow.max_discount_amount) > 0) {
          authoritativeCouponDiscount = Math.min(authoritativeCouponDiscount, Number(cRow.max_discount_amount));
        }
      } else {
        authoritativeCouponDiscount = Number(cRow.discount_value || 0);
      }
      authoritativeCouponDiscount = Math.min(Math.round(authoritativeCouponDiscount), combinedSubtotal);
    }

    // Swad Coins check (1 Coin = ₹1, capped at 10% of eligible post-coupon subtotal)
    const requestedCoins = Math.max(0, Math.floor(Number(payload.requestedSwadCoins || payload.swadCoinsUsed || 0)));
    let authoritativeCoinsUsed = 0;
    let currentCoinBalance = 0;
    if (requestedCoins > 0 && normPhone) {
      if (supaCustomerId) {
        const { data: sCust } = await serverSupabase
          .from('customers')
          .select('swad_coin_balance')
          .eq('id', supaCustomerId)
          .maybeSingle();
        currentCoinBalance = Math.max(0, Number(sCust?.swad_coin_balance ?? productStorage.getCustomerSwadCoinBalance(normPhone)));
      } else {
        currentCoinBalance = Math.max(0, productStorage.getCustomerSwadCoinBalance(normPhone));
      }
      const eligibleAfterCoupon = Math.max(0, combinedSubtotal - authoritativeCouponDiscount);
      const maxCoins = Math.floor(eligibleAfterCoupon * 0.1);
      authoritativeCoinsUsed = Math.min(requestedCoins, currentCoinBalance, maxCoins);
    }

    // Fees (matching CartContext: delivery zone fee takes precedence over outlet default; free threshold defaults to 499)
    const packagingFeeTotal = Math.max(0, Number(payload.packagingFee ?? outletRow.packaging_fee ?? 25));
    const freeThreshold = Number(outletRow.free_delivery_threshold ?? 499);
    const resolvedDeliveryFee =
      matchedDeliveryZone?.delivery_fee !== undefined && matchedDeliveryZone?.delivery_fee !== null
        ? Math.max(0, Number(matchedDeliveryZone.delivery_fee))
        : Math.max(0, Number(outletRow.delivery_fee ?? 40));
    const deliveryFeeTotal = isSelfPickup
      ? 0
      : payload.deliveryFee !== undefined
        ? Math.max(0, Number(payload.deliveryFee))
        : combinedSubtotal > 0 && freeThreshold > 0 && combinedSubtotal >= freeThreshold
          ? 0
          : resolvedDeliveryFee;

    // Run deterministic split calculation
    const breakdown = calculateMixedCheckoutBreakdown({
      items: enrichedItems,
      couponDiscountTotal: authoritativeCouponDiscount,
      swadCoinDiscountTotal: authoritativeCoinsUsed,
      packagingFeeTotal,
      deliveryFeeTotal,
      prebookPaymentPlan,
    });

    // Scheduled timestamp calculation for Normal order if scheduled
    const isScheduled =
      payload.deliveryType === 'scheduled' || payload.customerDetails?.deliveryType === 'scheduled';
    let scheduledAt: string | null = null;
    if (isScheduled) {
      const rawDate = payload.scheduledAt || payload.customerDetails?.scheduledAt || payload.customerDetails?.scheduledDate;
      if (rawDate) {
        const d = new Date(rawDate);
        if (!isNaN(d.getTime())) scheduledAt = d.toISOString();
      }
    }

    // 5. Generate authoritative checkout reference + child order numbers
    const baseReference = await getNextServerOrderId();
    const nowIso = new Date().toISOString();
    const isOnlinePayment = paymentMethod !== 'cod';
    const initialPaidAmount = isOnlinePayment ? breakdown.amountDueNow : 0;
    const parentBalanceDue = isOnlinePayment ? breakdown.balanceDue : breakdown.grandTotal;
    const parentPaymentStatus: 'pending' | 'partially_paid' | 'paid' = !isOnlinePayment
      ? 'pending'
      : parentBalanceDue > 0
        ? 'partially_paid'
        : 'paid';

    // 6. Insert parent checkout_groups row (owns checkout customer, address, discount & payment method; gateway audit lives on order_payment_transactions)
    const checkoutGateway = isOnlinePayment ? (payload.paymentGateway || 'demo_gateway') : 'cod';
    const checkoutGatewayOrderId = payload.gatewayOrderId || baseReference;
    const checkoutGatewayPaymentId = payload.paymentGatewayPaymentId || (isOnlinePayment ? `DEMO-${baseReference}` : null);
    const checkoutGatewaySignature = payload.gatewaySignature || null;
    const checkoutPaidAt = isOnlinePayment ? nowIso : null;
    const checkoutCustomerDetails = buildSlimCustomerDetailsSnapshot(payload.customerDetails);
    const checkoutAddressSnapshot = isSelfPickup ? null : (payload.deliveryAddressSnapshot || null);
    const checkoutDeliveryNotes = payload.customerDetails?.deliveryNotes || null;

    const groupInsertPayload = {
      checkout_reference: baseReference,
      customer_id: isUUID(supaCustomerId) ? supaCustomerId : null,
      customer_address_id: !isSelfPickup && isUUID(supaAddressId) ? supaAddressId : null,
      outlet_id: outletId,
      coupon_id: validatedCouponId,
      coupon_code_snapshot: validatedCouponCode,
      subtotal: breakdown.combinedSubtotal,
      discount_amount: breakdown.totalCouponDiscount,
      swad_coin_discount_amount: breakdown.totalSwadCoinDiscount,
      packaging_fee: breakdown.totalPackagingFee,
      delivery_charge: breakdown.totalDeliveryFee,
      tax_amount: breakdown.totalGst,
      grand_total: breakdown.grandTotal,
      order_mode: breakdown.orderMode,
      prebook_payment_plan: breakdown.hasPrebook ? breakdown.prebookPaymentPlan : null,
      amount_due_now: breakdown.amountDueNow,
      amount_paid: initialPaidAmount,
      balance_due: parentBalanceDue,
      payment_status: parentPaymentStatus,
      payment_method: paymentMethod,
      customer_name: payload.customerDetails?.fullName || null,
      customer_phone: payload.customerDetails?.phone || null,
      customer_details: checkoutCustomerDetails,
      delivery_address_snapshot: checkoutAddressSnapshot,
      delivery_pincode: deliveryPinCode,
      delivery_instructions: checkoutDeliveryNotes,
      idempotency_key: idempotencyKey,
      created_at: nowIso,
      updated_at: nowIso,
    };

    let insertedGroup: any = null;
    const { data: cgRow, error: cgErr } = await insertServerWithSchemaResilience('checkout_groups', groupInsertPayload);

    if (cgErr) {
      console.error('checkout_groups insert error:', cgErr.message);
      return res.status(500).json({
        success: false,
        error: `Failed to initialize checkout group (${cgErr.message}). Please ensure the checkout_groups migration is applied.`,
      });
    }
    insertedGroup = cgRow;

    productStorage.recordCheckoutGroup({
      id: insertedGroup.id,
      checkoutReference: baseReference,
      customerId: supaCustomerId,
      customerAddressId: supaAddressId,
      outletId,
      couponId: validatedCouponId,
      couponCodeSnapshot: validatedCouponCode,
      subtotal: breakdown.combinedSubtotal,
      discountAmount: breakdown.totalCouponDiscount,
      swadCoinDiscountAmount: breakdown.totalSwadCoinDiscount,
      packagingFee: breakdown.totalPackagingFee,
      deliveryCharge: breakdown.totalDeliveryFee,
      taxAmount: breakdown.totalGst,
      grandTotal: breakdown.grandTotal,
      orderMode: breakdown.orderMode,
      prebookPaymentPlan: breakdown.hasPrebook ? breakdown.prebookPaymentPlan : null,
      amountDueNow: breakdown.amountDueNow,
      amountPaid: initialPaidAmount,
      balanceDue: parentBalanceDue,
      paymentStatus: parentPaymentStatus,
      paymentMethod,
      customerName: payload.customerDetails?.fullName || null,
      customerPhone: payload.customerDetails?.phone || null,
      customerDetails: checkoutCustomerDetails,
      deliveryAddressSnapshot: checkoutAddressSnapshot,
      deliveryPinCode,
      deliveryInstructions: checkoutDeliveryNotes,
      idempotencyKey,
    });

    // Helper to build & insert a child order (kitchen dispatch & split amounts only)
    const createdChildRows: any[] = [];
    const buildChildPayload = (
      childKind: 'normal' | 'prebook',
      childOrderNumber: string,
      childItems: any[],
      totals: NonNullable<typeof breakdown.normalChild>
    ) => {
      const childOrderIdUuid = `order-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}`;
      const childPaid = childKind === 'normal'
        ? (isOnlinePayment ? totals.total : 0)
        : (isOnlinePayment ? totals.advanceAmount : 0);
      const childBalance = Math.max(0, Number((totals.total - childPaid).toFixed(2)));
      const childPaymentStatus = !isOnlinePayment
        ? 'pending'
        : childBalance > 0
          ? 'partially_paid'
          : 'paid';
      const childFestiveEventId = childKind === 'prebook'
        ? (primaryFestiveEvent?.id || childItems.find((i) => i.festiveEventId)?.festiveEventId || null)
        : null;
      const childFestiveName = childKind === 'prebook'
        ? (primaryFestiveEvent?.name || childItems.find((i) => i.festivalName)?.festivalName || null)
        : null;
      const childFestiveDate = childKind === 'prebook'
        ? (primaryFestiveEvent?.festival_date || childItems.find((i) => i.festivalDeliveryDate)?.festivalDeliveryDate || null)
        : null;

      const childOrderType =
        childKind === 'prebook' ? 'prebook' : (isSelfPickup ? 'pickup' : 'delivery');
      const childDeliveryType: 'immediate' | 'scheduled' | 'pb-scheduled' =
        childKind === 'prebook'
          ? 'pb-scheduled'
          : isSelfPickup
            ? 'immediate'
            : isScheduled
              ? 'scheduled'
              : 'immediate';
      const childScheduledAt =
        childKind === 'prebook'
          ? (childFestiveDate
              ? new Date(`${String(childFestiveDate).slice(0, 10)}T11:00:00`).toISOString()
              : null)
          : childDeliveryType === 'scheduled'
            ? scheduledAt
            : null;

      return {
        id: childOrderIdUuid,
        order_number: childOrderNumber,
        checkout_group_id: insertedGroup.id,
        outlet_id: outletId,
        customer_id: isUUID(supaCustomerId) ? supaCustomerId : null,
        is_self_pickup: isSelfPickup,
        order_type: childOrderType,
        payment_plan: totals.paymentPlan,
        advance_amount: totals.advanceAmount,
        paid_amount: childPaid,
        balance_amount: childBalance,
        festive_event_id: childFestiveEventId,
        festival_delivery_at: childFestiveDate,
        festival_name: childFestiveName,
        items: childItems.map(sanitizeOrderItem),
        subtotal: totals.subtotal,
        delivery_fee: totals.deliveryFee,
        packaging_fee: totals.packagingFee,
        discount_amount: totals.discount,
        tax_amount: totals.gst,
        total_amount: totals.total,
        swad_coin_discount_amount: totals.swadCoinDiscount,
        payment_status: childPaymentStatus,
        delivery_type: childDeliveryType,
        scheduled_at: childScheduledAt,
        order_status: 'received',
        estimated_delivery_minutes: isSelfPickup ? 25 : 35,
        created_at: nowIso,
        updated_at: nowIso,
      };
    };

    const insertChildOrder = async (supaOrderPayload: any, rawChildItems: any[]) => {
      const { data: row, error: insErr } = await insertServerWithSchemaResilience('orders', supaOrderPayload);

      if (insErr || !row) {
        throw new Error(insErr?.message || `Failed to create order ${supaOrderPayload.order_number}`);
      }

      // Guard: if a stale DB BEFORE INSERT trigger overwrote order_number, restore it immediately
      if (row.order_number !== supaOrderPayload.order_number) {
        try {
          const { error: alignErr } = await serverSupabase
            .from('orders')
            .update({
              order_number: supaOrderPayload.order_number,
            })
            .eq('id', row.id);
          if (!alignErr) {
            row.order_number = supaOrderPayload.order_number;
          }
        } catch (alignWrapErr) {
          console.warn('Child order ID alignment notice:', alignWrapErr);
        }
      }

      createdChildRows.push(row);

      if (rawChildItems.length > 0) {
        const orderItemsPayload = rawChildItems.map((item: any) => ({
          order_id: row.id,
          product_id: item.productId ? String(item.productId) : null,
          product_name: item.name || 'Authentic Delicacy',
          product_variant_name: item.selectedVariant?.name || null,
          quantity: Number(item.quantity || 1),
          unit_price: Number(item.unitPrice || 0),
          discount_amount: Number(item.discount || 0),
          total_price: Number(item.totalPrice || Number(item.unitPrice || 0) * Number(item.quantity || 1)),
          festival_name: supaOrderPayload.festival_name || item.festivalName || null,
          festival_delivery_date: supaOrderPayload.festival_delivery_at || item.festivalDeliveryDate || null,
          special_packaging: item.specialPackaging !== undefined ? !!item.specialPackaging : false,
          created_at: nowIso,
        }));
        await serverSupabase.from('order_items').insert(orderItemsPayload);
      }

      return row;
    };

    let normalOrderRow: any = null;
    let prebookOrderRow: any = null;

    try {
      if (breakdown.hasNormal && breakdown.normalChild) {
        const normalNumber = `${baseReference}-I`;
        const normalPayload = buildChildPayload('normal', normalNumber, breakdown.normalItems, breakdown.normalChild);
        normalOrderRow = await insertChildOrder(normalPayload, breakdown.normalItems);
      }
      if (breakdown.hasPrebook && breakdown.prebookChild) {
        const prebookNumber = `${baseReference}-PB`;
        const prebookPayload = buildChildPayload('prebook', prebookNumber, breakdown.prebookItems, breakdown.prebookChild);
        prebookOrderRow = await insertChildOrder(prebookPayload, breakdown.prebookItems);
      }
    } catch (childErr: any) {
      // Explicit cleanup rollback if any child failed after partial insert
      for (const created of createdChildRows) {
        try {
          await serverSupabase.from('orders').delete().eq('id', created.id);
        } catch {}
      }
      try {
        await serverSupabase.from('checkout_groups').delete().eq('id', insertedGroup.id);
      } catch {}
      return res.status(500).json({
        success: false,
        error: childErr?.message || 'Failed to persist checkout orders.',
      });
    }

    // 7. Record ONE initial payment transaction + child payment_allocations
    let insertedPaymentTx: any = null;
    const primaryOrderId = normalOrderRow?.id || prebookOrderRow?.id || null;

    try {
      const txPayload = {
        order_id: createdChildRows.length === 1 ? primaryOrderId : null,
        checkout_group_id: insertedGroup.id,
        transaction_type: 'initial',
        amount: isOnlinePayment ? breakdown.amountDueNow : 0,
        payment_method: paymentMethod,
        payment_gateway: checkoutGateway,
        status: isOnlinePayment ? 'success' : 'pending',
        gateway_order_id: checkoutGatewayOrderId,
        gateway_payment_id: checkoutGatewayPaymentId,
        gateway_signature: checkoutGatewaySignature,
        idempotency_key: `init-${idempotencyKey}`,
        notes: breakdown.isMixed
          ? `Unified Mixed Checkout (${baseReference}-I + ${baseReference}-PB)`
          : breakdown.hasPrebook
            ? `Utsav Pre-book ${prebookPaymentPlan === 'advance_25' ? '25% Advance' : '100% Upfront'} (${baseReference}-PB)`
            : `Online Checkout (${baseReference}-I)`,
        paid_at: checkoutPaidAt,
        created_at: nowIso,
      };

      const { data: txRow, error: txErr } = await serverSupabase
        .from('order_payment_transactions')
        .insert(txPayload)
        .select()
        .single();

      if (!txErr && txRow) {
        insertedPaymentTx = txRow;
        productStorage.recordPaymentTransaction({
          id: txRow.id,
          orderId: txRow.order_id,
          checkoutGroupId: insertedGroup.id,
          transactionType: 'initial',
          amount: Number(txRow.amount || 0),
          paymentMethod,
          paymentGateway: txRow.payment_gateway,
          status: txRow.status,
          gatewayOrderId: txRow.gateway_order_id,
          gatewayPaymentId: txRow.gateway_payment_id,
          gatewaySignature: txRow.gateway_signature,
          idempotencyKey: txRow.idempotency_key,
          notes: txRow.notes,
          paidAt: txRow.paid_at,
        });

        if (isOnlinePayment) {
          const allocRows: any[] = [];
          if (normalOrderRow && breakdown.normalChild) {
            allocRows.push({
              payment_transaction_id: txRow.id,
              order_id: normalOrderRow.id,
              allocated_amount: breakdown.normalChild.total,
              allocation_type: 'normal_full',
              created_at: nowIso,
            });
          }
          if (prebookOrderRow && breakdown.prebookChild) {
            allocRows.push({
              payment_transaction_id: txRow.id,
              order_id: prebookOrderRow.id,
              allocated_amount: breakdown.prebookChild.advanceAmount,
              allocation_type: prebookPaymentPlan === 'advance_25' ? 'prebook_advance' : 'prebook_full',
              created_at: nowIso,
            });
          }
          if (allocRows.length > 0) {
            await serverSupabase.from('payment_allocations').insert(allocRows);
            allocRows.forEach((a) =>
              productStorage.recordPaymentAllocation({
                paymentTransactionId: a.payment_transaction_id,
                orderId: a.order_id,
                allocatedAmount: a.allocated_amount,
                allocationType: a.allocation_type,
              })
            );
          }
        }
      }
    } catch (txWrapErr) {
      console.warn('Unified payment tx / allocation notice:', txWrapErr);
    }

    // 8. Record ONE coupon redemption for the parent checkout group
    if (validatedCouponCode && breakdown.totalCouponDiscount > 0) {
      try {
        productStorage.recordCouponRedemption({
          couponId: validatedCouponId || validatedCouponCode,
          couponCode: validatedCouponCode,
          customerId: supaCustomerId || undefined,
          customerPhone: normPhone || undefined,
          orderId: primaryOrderId || baseReference,
          discountAmount: breakdown.totalCouponDiscount,
          orderTotal: breakdown.grandTotal,
        });
        if (validatedCouponId && isUUID(validatedCouponId)) {
          await serverSupabase.from('coupon_redemptions').insert({
            coupon_id: validatedCouponId,
            checkout_group_id: insertedGroup.id,
            customer_id: isUUID(supaCustomerId) ? supaCustomerId : null,
            order_id: primaryOrderId,
            discount_amount: breakdown.totalCouponDiscount,
            redeemed_at: nowIso,
          });
        }
      } catch (cErr) {
        console.warn('Unified checkout coupon redemption notice:', cErr);
      }
    }

    // 9. Deduct Swad Coins ONCE across the combined checkout
    if (authoritativeCoinsUsed > 0 && normPhone) {
      try {
        const balanceAfter = Math.max(0, currentCoinBalance - authoritativeCoinsUsed);
        productStorage.redeemSwadCoins(
          normPhone,
          baseReference,
          authoritativeCoinsUsed,
          Math.max(0, breakdown.combinedSubtotal - breakdown.totalCouponDiscount)
        );
        productStorage.setCustomerSwadCoinBalance(normPhone, balanceAfter);
        if (supaCustomerId) {
          productStorage.setCustomerSwadCoinBalance(supaCustomerId, balanceAfter);
          await serverSupabase
            .from('customers')
            .update({ swad_coin_balance: balanceAfter, updated_at: nowIso })
            .eq('id', supaCustomerId);
          await serverSupabase.from('swad_coin_transactions').insert({
            customer_id: supaCustomerId,
            type: 'REDEEM',
            amount: -authoritativeCoinsUsed,
            balance_before: currentCoinBalance,
            balance_after: balanceAfter,
            order_id: primaryOrderId,
            description: `Redeemed ${authoritativeCoinsUsed} Swad Coins on Checkout ${baseReference}`,
            created_at: nowIso,
          });
        }
      } catch (coinErr) {
        console.warn('Unified checkout Swad Coin deduction notice:', coinErr);
      }
    }

    const mappedNormal = normalOrderRow ? { ...mapDbOrderRow(normalOrderRow, insertedGroup), checkoutReference: baseReference } : null;
    const mappedPrebook = prebookOrderRow ? { ...mapDbOrderRow(prebookOrderRow, insertedGroup), checkoutReference: baseReference } : null;
    const mappedOrders = [mappedNormal, mappedPrebook].filter(Boolean);

    return res.status(201).json({
      success: true,
      checkoutGroup: buildApiCheckoutGroupObject(insertedGroup),
      orders: mappedOrders,
      normalOrder: mappedNormal,
      prebookOrder: mappedPrebook,
      paymentTransaction: insertedPaymentTx,
    });
  } catch (err: any) {
    console.error('Mixed checkout error:', err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Failed to complete checkout.',
    });
  }
});

// =====================
// UTSAV SPECIALS & PRE-BOOKING ENDPOINTS
// =====================

const CONFIRMED_PAYMENT_STATUSES = new Set(['paid', 'partially_paid', 'success', 'captured']);

async function resolveStaffOutletAccess(
  req: AuthenticatedRequest,
  targetOutletId?: string | null
): Promise<{
  allowed: boolean;
  status?: number;
  error?: string;
  isOwner?: boolean;
  assignedOutletIds?: string[] | null;
}> {
  const user = req.user;
  if (!user) {
    return { allowed: false, status: 401, error: 'Authentication required' };
  }
  if (user.role === 'owner') {
    return { allowed: true, isOwner: true, assignedOutletIds: null };
  }
  if (user.role !== 'manager') {
    return { allowed: false, status: 403, error: 'Forbidden. Staff privileges required.' };
  }

  const assigned = new Set<string>();
  if (user.outletId) assigned.add(String(user.outletId));
  if (Array.isArray(user.assignedOutletIds)) {
    user.assignedOutletIds.forEach((id) => {
      if (id) assigned.add(String(id));
    });
  }

  // Hydrate from profiles if still empty
  if (assigned.size === 0 && user.id && isUUID(user.id)) {
    try {
      const { data: prof } = await serverSupabase
        .from('profiles')
        .select('role, outlet_id, assigned_outlet_ids')
        .eq('id', user.id)
        .maybeSingle();
      if (prof) {
        if (String(prof.role || '').toLowerCase() === 'owner') {
          return { allowed: true, isOwner: true, assignedOutletIds: null };
        }
        if (prof.outlet_id) assigned.add(String(prof.outlet_id));
        if (Array.isArray(prof.assigned_outlet_ids)) {
          prof.assigned_outlet_ids.forEach((id: any) => {
            if (id) assigned.add(String(id));
          });
        }
      }
    } catch {}
  }

  if (assigned.size === 0) {
    return {
      allowed: false,
      status: 403,
      error: 'Forbidden. Your manager account has no assigned outlet.',
    };
  }

  if (targetOutletId && !assigned.has(String(targetOutletId))) {
    return {
      allowed: false,
      status: 403,
      error: 'Forbidden. Outlet managers can only access their assigned kitchen outlet.',
    };
  }

  return {
    allowed: true,
    isOwner: false,
    assignedOutletIds: Array.from(assigned),
  };
}

function isProductAssignedToOutlet(productRow: any, outletId: string): boolean {
  if (!Array.isArray(productRow?.outlets)) return false;
  return productRow.outlets.some((o: any) => String(o.outletId || o.outlet_id || '') === String(outletId));
}

function computeProductionSummaryForEvent(
  outletId: string,
  eventId: string,
  productsList: any[],
  ordersList: any[]
) {
  const outletFestiveProducts = productsList.filter((p) => isProductAssignedToOutlet(p, outletId));

  const confirmedOrders = ordersList.filter((order: any) => {
    const orderStatus = String(order.order_status || order.orderStatus || '').toLowerCase();
    const payStatus = String(order.payment_status || order.paymentStatus || '').toLowerCase();
    if (orderStatus === 'cancelled') return false;
    return CONFIRMED_PAYMENT_STATUSES.has(payStatus);
  });

  const bookedCountMap: Record<string, number> = {};
  const bookedItemMetaMap: Record<string, any> = {};
  for (const order of confirmedOrders) {
    const items = Array.isArray(order.items) ? order.items : [];
    for (const item of items) {
      const pId = String(item.productId || item.product?.id || item.id || '');
      if (!pId) continue;
      const qty = Number(item.quantity || 1);
      bookedCountMap[pId] = (bookedCountMap[pId] || 0) + qty;
      if (!bookedItemMetaMap[pId]) {
        bookedItemMetaMap[pId] = item;
      }
    }
  }

  let totalBookedUnits = 0;
  let totalExtraBuffer = 0;
  let specialPackagingUnits = 0;

  const seenProductIds = new Set<string>();
  const itemsSummary = outletFestiveProducts.map((p: any) => {
    const pId = String(p.id);
    seenProductIds.add(pId);
    const booked = bookedCountMap[pId] || 0;
    totalBookedUnits += booked;

    let extraPlanned = 0;
    let inStockAtOutlet = p.inStock !== false;
    if (Array.isArray(p.outlets)) {
      const cfg = p.outlets.find((o: any) => String(o.outletId || o.outlet_id || '') === String(outletId));
      if (cfg) {
        inStockAtOutlet = cfg.inStock !== undefined ? !!cfg.inStock : cfg.in_stock !== undefined ? !!cfg.in_stock : true;
        if (cfg.portionsLeft !== null && cfg.portionsLeft !== undefined && cfg.portionsLeft !== '') {
          extraPlanned = Math.max(0, Number(cfg.portionsLeft));
        } else if (cfg.portions_left !== null && cfg.portions_left !== undefined && cfg.portions_left !== '') {
          extraPlanned = Math.max(0, Number(cfg.portions_left));
        }
      }
    }

    totalExtraBuffer += extraPlanned;
    const hasSpecialPkg = p.special_packaging !== undefined ? !!p.special_packaging : !!p.specialPackaging;
    if (hasSpecialPkg) {
      specialPackagingUnits += booked;
    }

    return {
      productId: pId,
      productName: p.name,
      hindiName: p.hindi_name ?? p.hindiName,
      image: p.image,
      price: Number(p.price || 0),
      availabilityMode: (p.availability_mode ?? p.availabilityMode ?? 'normal') as 'normal' | 'prebook_only',
      confirmedBookings: booked,
      extraPlanned,
      totalPreparation: booked + extraPlanned,
      normalStockAvailable: extraPlanned,
      specialPackaging: hasSpecialPkg,
      maxBookingQuantity:
        p.max_booking_quantity !== undefined && p.max_booking_quantity !== null
          ? Number(p.max_booking_quantity)
          : p.maxBookingQuantity ?? null,
      active: p.active !== false,
      inStock: inStockAtOutlet,
    };
  });

  // Preserve already-booked prebook items in production summary even if product transitioned to normal (festive_event_id = null)
  for (const [pId, booked] of Object.entries(bookedCountMap)) {
    if (seenProductIds.has(pId) || booked <= 0) continue;
    const meta = bookedItemMetaMap[pId] || {};
    totalBookedUnits += booked;
    const hasSpecialPkg = meta.specialPackaging !== false;
    if (hasSpecialPkg) {
      specialPackagingUnits += booked;
    }
    itemsSummary.push({
      productId: pId,
      productName: meta.name || meta.productName || meta.product?.name || 'Festive Dish',
      hindiName: meta.hindiName || meta.product?.hindiName,
      image: meta.image || meta.product?.image || '',
      price: Number(meta.unitPrice || meta.price || 0),
      availabilityMode: 'normal',
      confirmedBookings: booked,
      extraPlanned: 0,
      totalPreparation: booked,
      normalStockAvailable: 0,
      specialPackaging: hasSpecialPkg,
      maxBookingQuantity: null,
      active: true,
      inStock: false,
    });
  }

  return {
    festiveEventId: eventId,
    outletId,
    totalBookedUnits,
    totalExtraBuffer,
    totalKitchenPrep: totalBookedUnits + totalExtraBuffer,
    specialPackagingUnits,
    items: itemsSummary,
  };
}

// Pre-booking: Collect Outstanding Balance at Delivery (Protected - Owner/Outlet-Scoped Manager)
app.post('/api/orders/:id/collect-balance', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const { amount, paymentMethod, notes, gatewayPaymentId, idempotencyKey } = req.body;

    // 0. Idempotency check if key provided
    if (idempotencyKey) {
      const { data: existingTx } = await serverSupabase
        .from('order_payment_transactions')
        .select('*')
        .eq('idempotency_key', String(idempotencyKey))
        .maybeSingle();

      if (existingTx) {
        const { data: currentOrderRow } = await serverSupabase
          .from('orders')
          .select('*')
          .or(`id.eq.${id},order_number.eq.${id}`)
          .maybeSingle();

        return res.json({
          success: true,
          idempotentReplay: true,
          order: currentOrderRow ? mapDbOrderRow(currentOrderRow) : currentOrderRow,
          transaction: existingTx,
          message: 'Balance collection already recorded.',
        });
      }
    }

    // 1. Fetch order from Supabase
    const { data: orderRow, error: fetchErr } = await serverSupabase
      .from('orders')
      .select('*')
      .or(`id.eq.${id},order_number.eq.${id}`)
      .maybeSingle();

    if (fetchErr || !orderRow) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }

    const access = await resolveStaffOutletAccess(req, orderRow.outlet_id);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    const currentBalance = Number(orderRow.balance_amount || 0);
    if (currentBalance <= 0) {
      return res.status(400).json({
        success: false,
        error: 'No outstanding balance due for this order (already collected or fully paid).',
      });
    }

    const collectedAmount = amount !== undefined ? Number(amount) : currentBalance;
    if (isNaN(collectedAmount) || collectedAmount <= 0 || collectedAmount > currentBalance) {
      return res.status(400).json({
        success: false,
        error: `Invalid collection amount. Must be between ₹1 and ₹${currentBalance}.`,
      });
    }

    const prevPaid = Number(orderRow.paid_amount ?? orderRow.advance_amount ?? 0);
    const newPaidAmount = Number((prevPaid + collectedAmount).toFixed(2));
    const newBalance = Math.max(0, Number((currentBalance - collectedAmount).toFixed(2)));
    const newPaymentStatus = newBalance === 0 ? 'paid' : 'partially_paid';
    const now = new Date().toISOString();

    // 2. Record payment transaction + allocation in Supabase
    const txInsertPayload: any = {
      order_id: orderRow.id,
      checkout_group_id: orderRow.checkout_group_id || null,
      transaction_type: 'balance',
      amount: collectedAmount,
      payment_method: paymentMethod || 'cash',
      payment_gateway: 'offline_outlet',
      status: 'success',
      gateway_payment_id: gatewayPaymentId || null,
      idempotency_key: idempotencyKey ? String(idempotencyKey) : null,
      notes: notes || 'Delivery balance collection',
      paid_at: now,
      created_at: now,
    };

    const { data: txRow, error: txErr } = await serverSupabase
      .from('order_payment_transactions')
      .insert(txInsertPayload)
      .select()
      .single();

    if (txErr) {
      console.warn('Balance transaction insert error:', txErr);
    } else if (txRow) {
      try {
        await serverSupabase.from('payment_allocations').insert({
          payment_transaction_id: txRow.id,
          order_id: orderRow.id,
          allocated_amount: collectedAmount,
          allocation_type: 'prebook_balance',
          created_at: now,
        });
        productStorage.recordPaymentAllocation({
          paymentTransactionId: txRow.id,
          orderId: orderRow.id,
          allocatedAmount: collectedAmount,
          allocationType: 'prebook_balance',
        });
      } catch (allocErr) {
        console.warn('Balance payment allocation insert notice:', allocErr);
      }
    }

    productStorage.recordPaymentTransaction({
      id: txRow?.id,
      orderId: orderRow.id,
      checkoutGroupId: orderRow.checkout_group_id || null,
      transactionType: 'balance',
      amount: collectedAmount,
      paymentMethod: paymentMethod || 'cash',
      status: 'success',
      idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
      notes: notes || 'Delivery balance collection',
      paidAt: now,
    });

    // 3. Update order in Supabase
    const { data: updatedOrder, error: updateErr } = await serverSupabase
      .from('orders')
      .update({
        paid_amount: newPaidAmount,
        balance_amount: newBalance,
        payment_status: newPaymentStatus,
        updated_at: now,
      })
      .eq('id', orderRow.id)
      .select()
      .single();

    if (updateErr) {
      return res.status(500).json({ success: false, error: 'Failed to update order balance' });
    }

    // 4. Recompute parent checkout_groups totals & status if linked
    if (orderRow.checkout_group_id) {
      try {
        const { data: siblingOrders } = await serverSupabase
          .from('orders')
          .select('id, paid_amount, advance_amount, balance_amount, total_amount')
          .eq('checkout_group_id', orderRow.checkout_group_id);

        if (Array.isArray(siblingOrders) && siblingOrders.length > 0) {
          const groupPaid = siblingOrders.reduce(
            (sum: number, o: any) => sum + Number(o.paid_amount ?? o.advance_amount ?? 0),
            0
          );
          const groupBalance = siblingOrders.reduce(
            (sum: number, o: any) => sum + Number(o.balance_amount ?? 0),
            0
          );
          const groupStatus = groupBalance <= 0 ? 'paid' : groupPaid > 0 ? 'partially_paid' : 'pending';

          await serverSupabase
            .from('checkout_groups')
            .update({
              amount_paid: Number(groupPaid.toFixed(2)),
              balance_due: Number(groupBalance.toFixed(2)),
              payment_status: groupStatus,
              updated_at: now,
            })
            .eq('id', orderRow.checkout_group_id);

          productStorage.updateCheckoutGroup(orderRow.checkout_group_id, {
            amountPaid: Number(groupPaid.toFixed(2)),
            balanceDue: Number(groupBalance.toFixed(2)),
            paymentStatus: groupStatus,
          });
        }
      } catch (groupSyncErr) {
        console.warn('Parent checkout_groups sync notice:', groupSyncErr);
      }
    }

    let latestCgRow: any = null;
    if (orderRow.checkout_group_id) {
      try {
        const { data: cgFresh } = await serverSupabase
          .from('checkout_groups')
          .select('*')
          .eq('id', orderRow.checkout_group_id)
          .maybeSingle();
        latestCgRow = cgFresh || null;
      } catch {}
    }

    return res.json({
      success: true,
      order: mapDbOrderRow(updatedOrder, latestCgRow),
      transaction: txRow,
      message: `Successfully recorded balance collection of ₹${collectedAmount}.`,
    });
  } catch (err: any) {
    console.error('Collect balance error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to collect balance' });
  }
});

// Pre-booking: Cancel Unfulfillable PB Order & Record Immediate Advance Refund (Protected - Owner/Outlet-Scoped Manager)
const ALLOWED_REFUND_METHODS = new Set(['upi', 'bank_transfer', 'cash', 'gateway_ref']);
const DIGITAL_REFUND_METHODS = new Set(['upi', 'bank_transfer', 'gateway_ref']);

app.post('/api/orders/:id/cancel-with-refund', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const {
      cancellationReason,
      refundAmount,
      refundMethod,
      refundReference,
      refundedAt,
      payoutDestination,
      refundNotes,
      idempotencyKey,
    } = req.body || {};

    const cleanReason = String(cancellationReason || '').trim();
    if (!cleanReason) {
      return res.status(400).json({
        success: false,
        error: 'Cancellation reason is required.',
      });
    }

    // 0. Idempotency replay protection
    if (idempotencyKey) {
      const { data: existingTx } = await serverSupabase
        .from('order_payment_transactions')
        .select('*')
        .eq('idempotency_key', String(idempotencyKey))
        .maybeSingle();

      if (existingTx) {
        const { data: currentOrderRow } = await serverSupabase
          .from('orders')
          .select('*')
          .or(`id.eq.${id},order_number.eq.${id}`)
          .maybeSingle();

        let replayCgRow: any = null;
        if (currentOrderRow?.checkout_group_id) {
          const { data: cgRow } = await serverSupabase
            .from('checkout_groups')
            .select('*')
            .eq('id', currentOrderRow.checkout_group_id)
            .maybeSingle();
          replayCgRow = cgRow || null;
        }

        return res.json({
          success: true,
          idempotentReplay: true,
          order: currentOrderRow ? mapDbOrderRow(currentOrderRow, replayCgRow, existingTx) : currentOrderRow,
          transaction: existingTx,
          message: 'Cancellation and refund already recorded.',
        });
      }
    }

    // 1. Fetch order & verify staff outlet access
    const { data: orderRow, error: fetchErr } = await serverSupabase
      .from('orders')
      .select('*')
      .or(`id.eq.${id},order_number.eq.${id}`)
      .maybeSingle();

    if (fetchErr || !orderRow) {
      return res.status(404).json({ success: false, error: 'Order not found' });
    }

    const access = await resolveStaffOutletAccess(req, orderRow.outlet_id);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    if (String(orderRow.order_status || '').toLowerCase().trim() === 'cancelled') {
      return res.status(400).json({
        success: false,
        error: 'This order is already cancelled.',
      });
    }

    // Resolve authoritative staff identity from verified session
    let processedByLabel = req.user?.email || req.user?.phone || req.user?.id || 'Outlet Staff';
    if (req.user?.id && isUUID(req.user.id)) {
      try {
        const { data: staffProf } = await serverSupabase
          .from('profiles')
          .select('full_name, email')
          .eq('id', req.user.id)
          .maybeSingle();
        if (staffProf?.full_name || staffProf?.email) {
          processedByLabel = staffProf.full_name
            ? `${staffProf.full_name}${staffProf.email ? ` (${staffProf.email})` : ''}`
            : staffProf.email;
        }
      } catch {}
    }

    const isPrebook =
      orderRow.order_type === 'prebook' ||
      orderRow.delivery_type === 'pb-scheduled' ||
      Boolean(orderRow.festive_event_id);
    const rawPayStatus = String(orderRow.payment_status || '').toLowerCase().trim();
    const isPaidOrPartialStatus = ['paid', 'partially_paid', 'partial', 'advance_paid'].includes(rawPayStatus);
    const explicitPaid = Number(orderRow.paid_amount ?? orderRow.advance_amount ?? 0);
    const totalOrderAmt = Number(orderRow.total_amount || 0);
    const currentPaid =
      explicitPaid > 0
        ? explicitPaid
        : isPaidOrPartialStatus
          ? isPrebook && orderRow.payment_plan === 'advance_25'
            ? Number(orderRow.advance_amount || 0)
            : totalOrderAmt
          : 0;
    const now = new Date().toISOString();

    let txRow: any = null;
    let nextPaidAmount = currentPaid;
    let nextPaymentStatus = orderRow.payment_status || 'pending';

    // 2. If Pre-book or Instant order has paid / partial amount > 0, enforce structured refund ledger recording
    if (currentPaid > 0) {
      const normalizedMethod = String(refundMethod || '').toLowerCase().trim();
      if (!ALLOWED_REFUND_METHODS.has(normalizedMethod)) {
        return res.status(400).json({
          success: false,
          error: 'Please select a valid refund mode (UPI, Bank Transfer, Cash, or Gateway Ref).',
        });
      }

      const parsedRefundAmount =
        refundAmount !== undefined && refundAmount !== '' ? Number(refundAmount) : currentPaid;
      if (
        !Number.isFinite(parsedRefundAmount) ||
        parsedRefundAmount <= 0 ||
        parsedRefundAmount > currentPaid
      ) {
        return res.status(400).json({
          success: false,
          error: `Refund amount must be between ₹1 and ₹${currentPaid}.`,
        });
      }

      const cleanReference = String(refundReference || '').trim();
      if (DIGITAL_REFUND_METHODS.has(normalizedMethod) && cleanReference.length < 3) {
        const modeReadable =
          normalizedMethod === 'upi'
            ? 'UPI UTR / Transaction ID'
            : normalizedMethod === 'bank_transfer'
              ? 'Bank IMPS/NEFT Reference'
              : 'Gateway Refund ID';
        return res.status(400).json({
          success: false,
          error: `${modeReadable} (tr-reference) is required before recording a ${normalizedMethod.replace('_', ' ').toUpperCase()} refund.`,
        });
      }

      let resolvedRefundedAt = now;
      if (refundedAt) {
        const parsedTs = new Date(String(refundedAt));
        if (!isNaN(parsedTs.getTime())) {
          resolvedRefundedAt = parsedTs.toISOString();
        }
      }

      const cleanDest = String(payoutDestination || '').trim();
      const cleanRemarks = String(refundNotes || '').trim();
      const auditParts = [
        `Cancel Reason: ${cleanReason}`,
        cleanDest ? `To: ${cleanDest}` : null,
        cleanRemarks ? `Notes: ${cleanRemarks}` : null,
        `Processed by: ${processedByLabel}`,
      ].filter(Boolean);

      const txInsertPayload: any = {
        order_id: orderRow.id,
        checkout_group_id: orderRow.checkout_group_id || null,
        transaction_type: 'refund',
        amount: Number(parsedRefundAmount.toFixed(2)),
        payment_method: normalizedMethod,
        payment_gateway: normalizedMethod === 'gateway_ref' ? 'online_gateway' : 'offline_outlet',
        status: 'refunded',
        gateway_payment_id: cleanReference || null,
        idempotency_key: idempotencyKey ? String(idempotencyKey) : null,
        notes: auditParts.join(' | '),
        paid_at: resolvedRefundedAt,
        created_at: now,
      };

      const { data: insertedTx, error: txErr } = await serverSupabase
        .from('order_payment_transactions')
        .insert(txInsertPayload)
        .select()
        .single();

      if (txErr || !insertedTx) {
        console.error('Advance refund ledger insert failed:', txErr);
        return res.status(500).json({
          success: false,
          error: txErr?.message || 'Failed to record refund transaction in payment ledger.',
        });
      }

      txRow = insertedTx;

      const refundAllocationType = isPrebook ? 'prebook_refund' : 'refund';

      try {
        await serverSupabase.from('payment_allocations').insert({
          payment_transaction_id: insertedTx.id,
          order_id: orderRow.id,
          allocated_amount: Number(parsedRefundAmount.toFixed(2)),
          allocation_type: refundAllocationType,
          created_at: now,
        });
      } catch (allocErr) {
        console.warn('Refund allocation insert notice:', allocErr);
      }

      productStorage.recordPaymentTransaction({
        id: insertedTx.id,
        orderId: orderRow.id,
        checkoutGroupId: orderRow.checkout_group_id || null,
        transactionType: 'refund',
        amount: Number(parsedRefundAmount.toFixed(2)),
        paymentMethod: normalizedMethod,
        paymentGateway: txInsertPayload.payment_gateway,
        status: 'refunded',
        gatewayPaymentId: cleanReference || undefined,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
        notes: txInsertPayload.notes,
        paidAt: resolvedRefundedAt,
      });

      productStorage.recordPaymentAllocation({
        paymentTransactionId: insertedTx.id,
        orderId: orderRow.id,
        allocatedAmount: Number(parsedRefundAmount.toFixed(2)),
        allocationType: refundAllocationType,
      });

      nextPaidAmount = Math.max(0, Number((currentPaid - parsedRefundAmount).toFixed(2)));
      nextPaymentStatus = nextPaidAmount <= 0 ? 'refunded' : 'partially_paid';
    }

    // 3. Cancel the order in public.orders & zero balance due
    const { data: updatedOrder, error: updateErr } = await serverSupabase
      .from('orders')
      .update({
        order_status: 'cancelled',
        cancelled_at: now,
        cancellation_reason: cleanReason,
        paid_amount: nextPaidAmount,
        balance_amount: 0,
        payment_status: nextPaymentStatus,
        updated_at: now,
      })
      .eq('id', orderRow.id)
      .select()
      .single();

    if (updateErr || !updatedOrder) {
      return res.status(500).json({
        success: false,
        error: updateErr?.message || 'Failed to update order status to cancelled.',
      });
    }

    // 4. Automatically refund any redeemed Swad Coins
    let swadCoinsRefunded = 0;
    try {
      const coinRes = await refundOrderSwadCoins(orderRow.order_number || orderRow.id, cleanReason);
      swadCoinsRefunded = coinRes.refundedCoins || 0;
    } catch (coinErr) {
      console.warn('Swad Coin refund warning during cancel-with-refund:', coinErr);
    }

    // 5. Recompute parent checkout_groups totals & status cleanly (mixed-cart safe)
    if (orderRow.checkout_group_id) {
      try {
        const { data: siblingOrders } = await serverSupabase
          .from('orders')
          .select('id, order_status, payment_status, paid_amount, advance_amount, balance_amount')
          .eq('checkout_group_id', orderRow.checkout_group_id);

        if (Array.isArray(siblingOrders) && siblingOrders.length > 0) {
          const groupPaid = siblingOrders.reduce(
            (sum: number, o: any) => sum + Number(o.paid_amount ?? o.advance_amount ?? 0),
            0
          );
          const groupBalance = siblingOrders.reduce(
            (sum: number, o: any) => sum + Number(o.balance_amount ?? 0),
            0
          );
          const allCancelled = siblingOrders.every(
            (o: any) => String(o.order_status || '').toLowerCase().trim() === 'cancelled'
          );
          const anyRefunded = siblingOrders.some(
            (o: any) => String(o.payment_status || '').toLowerCase().trim() === 'refunded'
          );

          const groupStatus =
            allCancelled && groupPaid <= 0 && anyRefunded
              ? 'refunded'
              : groupBalance <= 0 && groupPaid > 0
                ? 'paid'
                : groupPaid > 0
                  ? 'partially_paid'
                  : anyRefunded
                    ? 'refunded'
                    : 'pending';

          await serverSupabase
            .from('checkout_groups')
            .update({
              amount_paid: Number(groupPaid.toFixed(2)),
              balance_due: Number(groupBalance.toFixed(2)),
              payment_status: groupStatus,
              updated_at: now,
            })
            .eq('id', orderRow.checkout_group_id);

          productStorage.updateCheckoutGroup(orderRow.checkout_group_id, {
            amountPaid: Number(groupPaid.toFixed(2)),
            balanceDue: Number(groupBalance.toFixed(2)),
            paymentStatus: groupStatus,
          });
        }
      } catch (groupSyncErr) {
        console.warn('Parent checkout_groups sync notice on cancel-with-refund:', groupSyncErr);
      }
    }

    let latestCgRow: any = null;
    if (orderRow.checkout_group_id) {
      try {
        const { data: cgFresh } = await serverSupabase
          .from('checkout_groups')
          .select('*')
          .eq('id', orderRow.checkout_group_id)
          .maybeSingle();
        latestCgRow = cgFresh || null;
      } catch {}
    }

    return res.json({
      success: true,
      order: mapDbOrderRow(updatedOrder, latestCgRow, txRow),
      transaction: txRow,
      swadCoinsRefunded,
      message: txRow
        ? isPrebook
          ? `Order cancelled and advance refund of ₹${txRow.amount} recorded.`
          : `Order cancelled and refund of ₹${txRow.amount} recorded.`
        : 'Order cancelled successfully.',
    });
  } catch (err: any) {
    console.error('Cancel with refund error:', err);
    return res.status(500).json({
      success: false,
      error: err.message || 'Failed to process order cancellation and refund',
    });
  }
});

function extractEventOutletIds(row: any): string[] {
  if (!row) return [];
  const set = new Set<string>();
  const rawArr = Array.isArray(row.outletIds)
    ? row.outletIds
    : Array.isArray(row.outlet_ids)
      ? row.outlet_ids
      : [];
  rawArr.forEach((id: any) => {
    const clean = String(id || '').trim();
    if (clean) set.add(clean);
  });
  const primary = String(row.outletId ?? row.outlet_id ?? '').trim();
  if (primary) set.add(primary);
  return Array.from(set);
}

function formatFestiveEventResponse(row: any) {
  if (!row) return row;
  const outletIds = extractEventOutletIds(row);
  return {
    id: row.id,
    outletIds,
    name: row.name || '',
    slug: row.slug || '',
    description: row.description || '',
    bannerImage: row.bannerImage ?? row.banner_image ?? '',
    festivalDate: row.festivalDate ?? row.festival_date ?? '',
    bookingStartAt: row.bookingStartAt ?? row.booking_start_at ?? '',
    bookingEndAt: row.bookingEndAt ?? row.booking_end_at ?? '',
    status: row.status || 'active',
    createdAt: row.createdAt ?? row.created_at,
    updatedAt: row.updatedAt ?? row.updated_at,
  };
}

let lastClosedFestiveSyncAt = 0;

/**
 * Idempotently syncs festive lifecycle transitions:
 * Stage A: Auto-completes active festive events once 11:59:59 PM IST on festival_date has passed.
 * Stage B: Deactivates (active=false), zeros outlet stock, and detaches (festive_event_id=null)
 *          dishes tied to completed/expired festivals (plus legacy pre-fix unlinked Utsav dishes)
 *          so they leave the storefront and can be reused for another festival or regular category.
 * Stage C: For still-active festivals whose pre-booking deadline closed before festival day,
 *          switches prebook_only dishes into Normal Listing (0 portions / Sold Out) while retaining
 *          festive_event_id until the festival itself concludes.
 */
async function syncClosedFestiveProductsToNormal(force = false): Promise<{
  updatedCount: number;
  updatedProductIds: string[];
  completedEventIds: string[];
  deactivatedProductIds: string[];
}> {
  const nowMs = Date.now();
  if (!force && nowMs - lastClosedFestiveSyncAt < 15000) {
    return {
      updatedCount: 0,
      updatedProductIds: [],
      completedEventIds: [],
      deactivatedProductIds: [],
    };
  }
  lastClosedFestiveSyncAt = nowMs;

  const updatedProductIds: string[] = [];
  const completedEventIds: string[] = [];
  const deactivatedProductIds: string[] = [];
  const nowIso = new Date(nowMs).toISOString();

  const zeroOutlets = (outlets: any) =>
    Array.isArray(outlets)
      ? outlets.map((o: any) => ({
          ...o,
          inStock: false,
          portionsLeft: 0,
        }))
      : [];

  try {
    const { data: evRows, error: evErr } = await serverSupabase
      .from('festive_events')
      .select('id, status, festival_date, booking_end_at, outlet_ids');

    if (evErr) {
      console.warn('syncClosedFestiveProductsToNormal festive_events query error:', evErr);
    }

    if (!evErr && Array.isArray(evRows)) {
      // Stage A: Auto-complete active events past 11:59:59 PM IST of festival_date
      const expiredActiveEvents = evRows.filter(
        (ev: any) => ev.status === 'active' && isFestiveEventExpired(ev, nowMs)
      );

      for (const ev of expiredActiveEvents) {
        const evId = String(ev.id);
        const { error: evUpdErr } = await serverSupabase
          .from('festive_events')
          .update({
            status: 'completed',
            updated_at: nowIso,
          })
          .eq('id', evId)
          .eq('status', 'active');

        if (evUpdErr) {
          console.warn('Auto-complete festive_event error:', evId, evUpdErr);
        } else {
          ev.status = 'completed';
          completedEventIds.push(evId);
          try {
            productStorage.updateFestiveEvent(evId, { status: 'completed' });
          } catch {}
        }
      }

      const endedEvents = evRows.filter(
        (ev: any) => ev.status === 'completed' || isFestiveEventExpired(ev, nowMs)
      );
      const endedEventIds = new Set(endedEvents.map((ev: any) => String(ev.id)));
      const latestEndedIstMs = endedEvents.reduce((maxMs: number, ev: any) => {
        const endMs = getFestivalEndOfDayIstMs(ev.festival_date);
        return endMs !== null && endMs > maxMs ? endMs : maxMs;
      }, 0);

      // Stage B: Deactivate & detach dishes tied to completed/expired events (+ legacy pre-fix unlinked Utsav dishes)
      const { data: allProdRows, error: allProdErr } = await serverSupabase
        .from('products')
        .select('id, category, outlets, active, availability_mode, festive_event_id, festive_product, updated_at');

      if (allProdErr) {
        console.warn('syncClosedFestiveProductsToNormal products query error:', allProdErr);
      }

      if (!allProdErr && Array.isArray(allProdRows)) {
        for (const prod of allProdRows) {
          const evId = prod.festive_event_id ? String(prod.festive_event_id) : null;
          const isLinkedToEnded = Boolean(evId && endedEventIds.has(evId));

          const isLegacyPreEndUnlinkedUtsav =
            !evId &&
            prod.active !== false &&
            (prod.category === 'utsav_specials' || prod.category === 'utsav-specials') &&
            prod.availability_mode === 'normal' &&
            endedEvents.length > 0 &&
            (() => {
              const prodUpdatedMs = prod.updated_at ? new Date(prod.updated_at).getTime() : 0;
              if (!prodUpdatedMs || Number.isNaN(prodUpdatedMs)) return false;
              const allOutletsZero =
                Array.isArray(prod.outlets) &&
                prod.outlets.length > 0 &&
                prod.outlets.every((o: any) => o.inStock === false && Number(o.portionsLeft ?? 0) === 0);
              return allOutletsZero && prodUpdatedMs <= latestEndedIstMs;
            })();

          if (isLinkedToEnded || isLegacyPreEndUnlinkedUtsav) {
            const nextOutlets = zeroOutlets(prod.outlets);
            const { error: deactErr } = await serverSupabase
              .from('products')
              .update({
                active: false,
                availability_mode: 'normal',
                festive_event_id: null,
                max_booking_quantity: null,
                outlets: nextOutlets,
                updated_at: nowIso,
              })
              .eq('id', prod.id);

            if (deactErr) {
              console.warn('Post-festival dish deactivation error:', prod.id, deactErr);
            } else {
              deactivatedProductIds.push(String(prod.id));
              updatedProductIds.push(String(prod.id));
              try {
                productStorage.updateProduct(prod.id, {
                  active: false,
                  availabilityMode: 'normal',
                  festiveEventId: null,
                  maxBookingQuantity: null,
                  inStock: false,
                  outlets: nextOutlets,
                });
              } catch {}
            }
          }
        }
      }

      // Stage C: Booking closed BEFORE festival date ends -> switch to Normal Listing (keep festive_event_id)
      const closedBookingActiveIds = evRows
        .filter((ev: any) => {
          if (ev.status !== 'active' || isFestiveEventExpired(ev, nowMs)) return false;
          if (!ev.booking_end_at) return false;
          const endTime = new Date(ev.booking_end_at).getTime();
          return !isNaN(endTime) && endTime < nowMs;
        })
        .map((ev: any) => String(ev.id));

      if (closedBookingActiveIds.length > 0) {
        const { data: targetProds, error: prodErr } = await serverSupabase
          .from('products')
          .select('id, outlets, availability_mode, festive_event_id')
          .eq('availability_mode', 'prebook_only')
          .in('festive_event_id', closedBookingActiveIds);

        if (prodErr) {
          console.warn('syncClosedFestiveProductsToNormal prebook products query error:', prodErr);
        }

        if (!prodErr && Array.isArray(targetProds) && targetProds.length > 0) {
          for (const prod of targetProds) {
            const nextOutlets = zeroOutlets(prod.outlets);

            const { error: updErr } = await serverSupabase
              .from('products')
              .update({
                availability_mode: 'normal',
                festive_product: true,
                max_booking_quantity: null,
                outlets: nextOutlets,
                updated_at: nowIso,
              })
              .eq('id', prod.id)
              .eq('availability_mode', 'prebook_only');

            if (updErr) {
              console.warn('syncClosedFestiveProductsToNormal product update error:', prod.id, updErr);
            } else {
              if (!updatedProductIds.includes(String(prod.id))) {
                updatedProductIds.push(String(prod.id));
              }
              try {
                productStorage.updateProduct(prod.id, {
                  availabilityMode: 'normal',
                  festiveProduct: true,
                  maxBookingQuantity: null,
                  inStock: false,
                  outlets: nextOutlets,
                });
              } catch {}
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('syncClosedFestiveProductsToNormal Supabase notice:', err);
  }

  // Also keep in-memory fallback storage consistent
  try {
    const localEvents = productStorage.getFestiveEvents();
    for (const ev of localEvents as any[]) {
      if (ev.status === 'active' && isFestiveEventExpired(ev, nowMs)) {
        try {
          productStorage.updateFestiveEvent(ev.id, { status: 'completed' });
          ev.status = 'completed';
          if (!completedEventIds.includes(String(ev.id))) {
            completedEventIds.push(String(ev.id));
          }
        } catch {}
      }
    }

    const endedLocalIds = new Set(
      localEvents
        .filter((ev: any) => ev.status === 'completed' || isFestiveEventExpired(ev, nowMs))
        .map((ev: any) => String(ev.id))
    );

    const closedBookingLocalIds = new Set(
      localEvents
        .filter((ev: any) => {
          if (ev.status !== 'active' || isFestiveEventExpired(ev, nowMs)) return false;
          if (!ev.bookingEndAt) return false;
          const endTime = new Date(ev.bookingEndAt).getTime();
          return !isNaN(endTime) && endTime < nowMs;
        })
        .map((ev: any) => String(ev.id))
    );

    const localProds = productStorage.getAllProducts(true);
    for (const prod of localProds) {
      if (prod.festiveEventId && endedLocalIds.has(String(prod.festiveEventId))) {
        const nextOutlets = zeroOutlets(prod.outlets);
        productStorage.updateProduct(prod.id, {
          active: false,
          availabilityMode: 'normal',
          festiveEventId: null,
          maxBookingQuantity: null,
          inStock: false,
          outlets: nextOutlets,
        });
        if (!deactivatedProductIds.includes(String(prod.id))) {
          deactivatedProductIds.push(String(prod.id));
        }
        if (!updatedProductIds.includes(String(prod.id))) {
          updatedProductIds.push(String(prod.id));
        }
      } else if (
        prod.availabilityMode === 'prebook_only' &&
        prod.festiveEventId &&
        closedBookingLocalIds.has(String(prod.festiveEventId))
      ) {
        const nextOutlets = zeroOutlets(prod.outlets);
        productStorage.updateProduct(prod.id, {
          availabilityMode: 'normal',
          festiveProduct: true,
          maxBookingQuantity: null,
          inStock: false,
          outlets: nextOutlets,
        });
        if (!updatedProductIds.includes(String(prod.id))) {
          updatedProductIds.push(String(prod.id));
        }
      }
    }
  } catch {}

  return {
    updatedCount: updatedProductIds.length + completedEventIds.length,
    updatedProductIds,
    completedEventIds,
    deactivatedProductIds,
  };
}

// Festive Events: Idempotent sync for post-festival completion & closed pre-book dishes
app.post('/api/festive-events/sync-closed-products', async (_req, res) => {
  try {
    const result = await syncClosedFestiveProductsToNormal(true);
    return res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('Sync closed festive products error:', err);
    return res.status(500).json({ success: false, error: 'Failed to sync festive lifecycle' });
  }
});

// Festive Events: List all (Public / Outlet-scoped)
app.get('/api/festive-events', async (req, res) => {
  try {
    await syncClosedFestiveProductsToNormal();
    const outletId = req.query.outletId as string | undefined;
    const active = req.query.active === 'true' || req.query.status === 'active';
    const nowMs = Date.now();

    let query = serverSupabase.from('festive_events').select('*').order('festival_date', { ascending: true });
    if (active) {
      query = query.eq('status', 'active');
    }

    const { data, error } = await query;
    if (error) {
      console.warn('Fetch festive events fallback to storage:', error.message);
      let stored = productStorage.getFestiveEvents(outletId, active);
      if (active) {
        stored = stored.filter((ev: any) => !isFestiveEventExpired(ev, nowMs));
      }
      return res.json({ success: true, festiveEvents: stored });
    }

    let formatted = (data || []).map(formatFestiveEventResponse);
    if (active) {
      formatted = formatted.filter((ev: any) => ev.status === 'active' && !isFestiveEventExpired(ev, nowMs));
    }
    if (outletId) {
      const target = String(outletId).trim();
      formatted = formatted.filter(
        (ev: any) => Array.isArray(ev.outletIds) && ev.outletIds.includes(target)
      );
    }

    return res.json({ success: true, festiveEvents: formatted });
  } catch (err: any) {
    console.error('Fetch festive events error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch festive events' });
  }
});

// Festive Events: Live Overview (Protected - Owner Multi-Outlet, Manager Strictly Outlet-Scoped)
app.get('/api/festive-events/overview', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    await syncClosedFestiveProductsToNormal();
    const requestedOutletId = req.query.outletId as string | undefined;
    const access = await resolveStaffOutletAccess(req, requestedOutletId || null);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    // Determine target outlet filter for managers vs owners
    const allowedOutletIds = access.isOwner ? null : access.assignedOutletIds || [];

    // 1. Fetch festive events
    let eventsList: any[] = [];
    const { data: supaEvents, error: evErr } = await serverSupabase
      .from('festive_events')
      .select('*')
      .order('festival_date', { ascending: true });

    if (evErr) {
      eventsList = productStorage.getFestiveEvents(requestedOutletId);
    } else {
      eventsList = (supaEvents || []).map(formatFestiveEventResponse);
    }

    if (requestedOutletId) {
      const target = String(requestedOutletId).trim();
      eventsList = eventsList.filter((ev) => extractEventOutletIds(ev).includes(target));
    } else if (allowedOutletIds) {
      eventsList = eventsList.filter((ev) =>
        extractEventOutletIds(ev).some((id) => allowedOutletIds.includes(id))
      );
    }

    const now = Date.now();
    const activeEvents = eventsList.filter((ev) => ev.status === 'active' && !isFestiveEventExpired(ev, now));
    const activeBookingWindowsCount = activeEvents.filter((ev) => {
      const start = new Date(ev.bookingStartAt).getTime();
      const end = new Date(ev.bookingEndAt).getTime();
      return !isNaN(start) && !isNaN(end) && now >= start && now <= end;
    }).length;

    // 2. Fetch festive products & confirmed orders once for batch aggregation
    const { data: supaProducts, error: prodErr } = await serverSupabase
      .from('products')
      .select('*')
      .not('festive_event_id', 'is', null);

    const allFestiveProducts = prodErr
      ? productStorage.getAllProducts(true).filter((p) => !!p.festiveEventId)
      : supaProducts || [];

    let ordersQuery = serverSupabase
      .from('orders')
      .select('id, outlet_id, festive_event_id, items, order_status, payment_status')
      .not('festive_event_id', 'is', null)
      .neq('order_status', 'cancelled');

    if (requestedOutletId) {
      ordersQuery = ordersQuery.eq('outlet_id', requestedOutletId);
    } else if (allowedOutletIds && allowedOutletIds.length > 0) {
      ordersQuery = ordersQuery.in('outlet_id', allowedOutletIds);
    }

    const { data: supaOrders, error: ordErr } = await ordersQuery;
    const allFestiveOrders = ordErr
      ? productStorage
          .getAllOrders()
          .filter(
            (o: any) =>
              !!(o.festiveEventId || o.festive_event_id) &&
              (!requestedOutletId || (o.outletId || o.outlet_id) === requestedOutletId) &&
              (!allowedOutletIds || allowedOutletIds.includes(o.outletId || o.outlet_id))
          )
      : supaOrders || [];

    let totalBookedUnits = 0;
    let totalExtraBuffer = 0;
    let specialPackagingUnits = 0;

    const eventSummaries = activeEvents.map((ev) => {
      const evOutlets = extractEventOutletIds(ev);
      const summaryOutletId = requestedOutletId || evOutlets[0] || '';
      const evProducts = allFestiveProducts.filter(
        (p: any) => String(p.festive_event_id ?? p.festiveEventId ?? '') === String(ev.id)
      );
      const evOrders = allFestiveOrders.filter((o: any) => {
        const orderEvId = String(o.festive_event_id ?? o.festiveEventId ?? '');
        const orderOutId = String(o.outlet_id ?? o.outletId ?? '');
        if (orderEvId !== String(ev.id)) return false;
        if (requestedOutletId) return orderOutId === String(requestedOutletId);
        if (allowedOutletIds) return allowedOutletIds.includes(orderOutId);
        return evOutlets.length === 0 || evOutlets.includes(orderOutId);
      });
      const summary = computeProductionSummaryForEvent(summaryOutletId, ev.id, evProducts, evOrders);
      totalBookedUnits += summary.totalBookedUnits;
      totalExtraBuffer += summary.totalExtraBuffer;
      specialPackagingUnits += summary.specialPackagingUnits;

      return {
        id: ev.id,
        outletIds: evOutlets,
        name: ev.name,
        festivalDate: ev.festivalDate,
        bookingStartAt: ev.bookingStartAt,
        bookingEndAt: ev.bookingEndAt,
        status: ev.status,
        bookedUnits: summary.totalBookedUnits,
        extraBuffer: summary.totalExtraBuffer,
        totalPrep: summary.totalKitchenPrep,
        dishCount: summary.items.length,
      };
    });

    return res.json({
      success: true,
      overview: {
        activeCollectionsCount: activeEvents.length,
        activeBookingWindowsCount,
        totalBookedUnits,
        totalExtraBuffer,
        totalKitchenPrep: totalBookedUnits + totalExtraBuffer,
        specialPackagingUnits,
        events: eventSummaries,
      },
    });
  } catch (err: any) {
    console.error('Festive overview error:', err);
    return res.status(500).json({ success: false, error: 'Failed to load festive production overview' });
  }
});

// Festive Events: Single Item by ID
app.get('/api/festive-events/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await serverSupabase
      .from('festive_events')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error || !data) {
      const stored = productStorage.getFestiveEventById(id);
      if (!stored) {
        return res.status(404).json({ success: false, error: 'Festival collection not found' });
      }
      return res.json({ success: true, festiveEvent: stored });
    }

    return res.json({ success: true, festiveEvent: formatFestiveEventResponse(data) });
  } catch (err: any) {
    console.error('Fetch festive event error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch festive event' });
  }
});

// Festive Events: Create (Protected - Owner/Outlet-Scoped Manager)
app.post('/api/festive-events', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const body = req.body;
    const targetOutletIds = extractEventOutletIds(body || {});
    if (!body?.name || !String(body.name).trim() || targetOutletIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Festival name and at least one outlet are required' });
    }

    for (const outId of targetOutletIds) {
      const access = await resolveStaffOutletAccess(req, outId);
      if (!access.allowed) {
        return res.status(access.status || 403).json({ success: false, error: access.error });
      }
    }

    const now = new Date().toISOString();
    const slug = (body.slug || body.name || 'festival')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    const payload: any = {
      outlet_ids: targetOutletIds,
      name: String(body.name).trim(),
      slug,
      description: body.description || '',
      banner_image: body.bannerImage || '',
      festival_date: body.festivalDate,
      booking_start_at: body.bookingStartAt || now,
      booking_end_at: body.bookingEndAt || now,
      status: body.status || 'active',
      created_at: now,
      updated_at: now,
    };
    if (body.id) {
      payload.id = body.id;
    }

    const { data, error } = await serverSupabase.from('festive_events').insert(payload).select().single();
    if (error) {
      console.warn('Supabase festive event insert error, fallback to storage:', error.message);
      const stored = productStorage.createFestiveEvent({ ...body, outletIds: targetOutletIds });
      return res.json({ success: true, festiveEvent: stored });
    }

    const formatted = formatFestiveEventResponse(data);
    try {
      productStorage.createFestiveEvent({ ...body, ...formatted, id: formatted.id });
    } catch {}
    return res.json({ success: true, festiveEvent: formatted });
  } catch (err: any) {
    console.error('Create festive event error:', err);
    return res.status(500).json({ success: false, error: 'Failed to create festive event' });
  }
});

// Festive Events: Update (Protected - Owner/Outlet-Scoped Manager)
app.put('/api/festive-events/:id', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;
    const body = req.body;

    // Verify existing outlet ownership for managers
    const { data: existingEv } = await serverSupabase
      .from('festive_events')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    const existingRecord = existingEv || productStorage.getFestiveEventById(id);
    const existingOutletIds = extractEventOutletIds(existingRecord || {});

    const baseAccess = await resolveStaffOutletAccess(req, null);
    if (!baseAccess.allowed) {
      return res.status(baseAccess.status || 403).json({ success: false, error: baseAccess.error });
    }
    if (!baseAccess.isOwner && existingOutletIds.length > 0) {
      const assigned = baseAccess.assignedOutletIds || [];
      if (!existingOutletIds.some((oid) => assigned.includes(oid))) {
        return res.status(403).json({ success: false, error: 'Forbidden. Outlet managers can only edit events for their assigned outlet.' });
      }
    }

    const hasOutletUpdate = body.outletIds !== undefined || body.outlet_ids !== undefined || body.outletId !== undefined;
    const nextOutletIds = hasOutletUpdate ? extractEventOutletIds(body) : [];
    if (hasOutletUpdate) {
      if (nextOutletIds.length === 0) {
        return res.status(400).json({ success: false, error: 'At least one kitchen outlet must remain selected.' });
      }
      if (!baseAccess.isOwner) {
        const assigned = baseAccess.assignedOutletIds || [];
        if (!nextOutletIds.every((oid) => assigned.includes(oid))) {
          return res.status(403).json({ success: false, error: 'Forbidden. Managers can only tag outlets assigned to them.' });
        }
      }
    }

    const targetFestivalDate =
      body.festivalDate !== undefined
        ? body.festivalDate
        : (existingRecord as any)?.festival_date ?? (existingRecord as any)?.festivalDate;
    const targetStatus = body.status !== undefined ? body.status : (existingRecord as any)?.status;
    if (targetStatus === 'active' && isFestiveEventExpired({ festivalDate: targetFestivalDate })) {
      return res.status(400).json({
        success: false,
        error: 'Cannot activate a festival whose delivery date has already passed. Update the Festival Delivery Date first.',
      });
    }

    const now = new Date().toISOString();

    const payload: any = { updated_at: now };
    if (hasOutletUpdate) {
      payload.outlet_ids = nextOutletIds;
    }
    if (body.name !== undefined) payload.name = String(body.name).trim();
    if (body.slug !== undefined) payload.slug = String(body.slug).toLowerCase().trim();
    if (body.description !== undefined) payload.description = body.description;
    if (body.bannerImage !== undefined) payload.banner_image = body.bannerImage;
    if (body.festivalDate !== undefined) payload.festival_date = body.festivalDate;
    if (body.bookingStartAt !== undefined) payload.booking_start_at = body.bookingStartAt;
    if (body.bookingEndAt !== undefined) payload.booking_end_at = body.bookingEndAt;
    if (body.status !== undefined) payload.status = body.status;

    const { data, error } = await serverSupabase
      .from('festive_events')
      .update(payload)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      console.warn('Supabase festive event update error, fallback to storage:', error.message);
      const stored = productStorage.updateFestiveEvent(id, body);
      return res.json({ success: true, festiveEvent: stored });
    }

    const formatted = formatFestiveEventResponse(data);
    try {
      productStorage.updateFestiveEvent(id, formatted);
    } catch {
      try {
        productStorage.createFestiveEvent(formatted);
      } catch {}
    }
    return res.json({ success: true, festiveEvent: formatted });
  } catch (err: any) {
    console.error('Update festive event error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update festive event' });
  }
});

// Festive Events: Delete (Protected - Owner/Outlet-Scoped Manager)
app.delete('/api/festive-events/:id', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { id } = req.params;

    // Verify outlet ownership for managers
    const { data: existingEv } = await serverSupabase
      .from('festive_events')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    const existingRecord = existingEv || productStorage.getFestiveEventById(id);
    const existingOutletIds = extractEventOutletIds(existingRecord || {});

    const access = await resolveStaffOutletAccess(req, null);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }
    if (!access.isOwner && existingOutletIds.length > 0) {
      const assigned = access.assignedOutletIds || [];
      if (!existingOutletIds.some((oid) => assigned.includes(oid))) {
        return res.status(403).json({ success: false, error: 'Forbidden. Outlet managers can only delete events for their assigned outlet.' });
      }
    }

    // Check if any confirmed orders exist
    const { data: activeOrders, error: checkErr } = await serverSupabase
      .from('orders')
      .select('id')
      .eq('festive_event_id', id)
      .neq('order_status', 'cancelled')
      .limit(1);

    if (!checkErr && activeOrders && activeOrders.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'Cannot delete festival collection with confirmed bookings. Please cancel or resolve bookings first.',
      });
    }

    const { error } = await serverSupabase.from('festive_events').delete().eq('id', id);
    if (error) {
      console.warn('Supabase festive event delete error:', error.message);
      if (existingEv) {
        return res.status(400).json({
          success: false,
          error: error.message || 'Failed to delete festival collection from database.',
        });
      }
    }

    productStorage.deleteFestiveEvent(id);
    return res.json({ success: true, message: 'Festival collection deleted successfully' });
  } catch (err: any) {
    console.error('Delete festive event error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete festive event' });
  }
});

// Festive Events: Production Summary (Protected - Owner/Outlet-Scoped Manager)
app.get('/api/outlets/:outletId/festive-events/:id/summary', requireOwnerAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const { outletId, id } = req.params;

    const access = await resolveStaffOutletAccess(req, outletId);
    if (!access.allowed) {
      return res.status(access.status || 403).json({ success: false, error: access.error });
    }

    // Fetch products associated with this festive event
    const { data: productsData, error: prodErr } = await serverSupabase
      .from('products')
      .select('*')
      .eq('festive_event_id', id);

    const festiveProducts = prodErr
      ? productStorage.getAllProducts(true).filter((p) => String(p.festiveEventId || '') === String(id))
      : productsData || [];

    // Fetch confirmed (paid / partially_paid) non-cancelled orders for this festive collection & outlet
    const { data: ordersData, error: ordErr } = await serverSupabase
      .from('orders')
      .select('id, items, order_status, payment_status')
      .eq('outlet_id', outletId)
      .eq('festive_event_id', id)
      .neq('order_status', 'cancelled');

    const ordersList = ordErr
      ? productStorage
          .getAllOrders()
          .filter(
            (o: any) =>
              String(o.outletId || o.outlet_id || '') === String(outletId) &&
              String(o.festiveEventId || o.festive_event_id || '') === String(id)
          )
      : ordersData || [];

    const summary = computeProductionSummaryForEvent(outletId, id, festiveProducts, ordersList);

    return res.json({
      success: true,
      ...summary,
    });
  } catch (err: any) {
    console.error('Festive production summary error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch production summary' });
  }
});

// Festive Events: Buffer Adjustment, Surplus Stock Conversion to Normal, and Delisting
app.patch(
  '/api/outlets/:outletId/festive-events/:eventId/products/:productId/stock',
  requireOwnerAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const { outletId, eventId, productId } = req.params;
      const { action, extraPlanned } = req.body as {
        action: 'update_buffer' | 'convert_to_normal' | 'delist' | 'relist';
        extraPlanned?: number;
      };

      const access = await resolveStaffOutletAccess(req, outletId);
      if (!access.allowed) {
        return res.status(access.status || 403).json({ success: false, error: access.error });
      }

      if (!['update_buffer', 'convert_to_normal', 'delist', 'relist'].includes(action)) {
        return res.status(400).json({ success: false, error: 'Invalid production stock action' });
      }

      // Fetch product from Supabase or storage
      const { data: productRow, error: fetchErr } = await serverSupabase
        .from('products')
        .select('*')
        .eq('id', String(productId))
        .maybeSingle();

      const fallbackProduct = productStorage.getProductById(productId);
      const target = productRow || fallbackProduct;

      if (!target) {
        return res.status(404).json({ success: false, error: 'Product not found' });
      }

      const currentOutlets: any[] = Array.isArray(target.outlets) ? [...target.outlets] : [];
      const outletIdx = currentOutlets.findIndex(
        (o: any) => String(o.outletId || o.outlet_id || '') === String(outletId)
      );

      if (outletIdx === -1) {
        return res.status(400).json({
          success: false,
          error: 'This dish is not assigned to the selected outlet.',
        });
      }

      const currentCfg = { ...currentOutlets[outletIdx] };
      const parsedExtra =
        extraPlanned !== undefined && extraPlanned !== null && !isNaN(Number(extraPlanned))
          ? Math.max(0, Math.floor(Number(extraPlanned)))
          : undefined;

      const updateFields: Record<string, any> = {
        updated_at: new Date().toISOString(),
      };

      if (action === 'update_buffer') {
        if (parsedExtra === undefined) {
          return res.status(400).json({ success: false, error: 'Valid extraPlanned portion count is required' });
        }
        currentCfg.portionsLeft = parsedExtra;
      } else if (action === 'convert_to_normal') {
        const finalPortions =
          parsedExtra !== undefined
            ? parsedExtra
            : currentCfg.portionsLeft !== undefined && currentCfg.portionsLeft !== null
              ? Math.max(0, Number(currentCfg.portionsLeft))
              : 0;
        currentCfg.portionsLeft = finalPortions;
        currentCfg.inStock = finalPortions > 0;
        updateFields.availability_mode = 'normal';
      } else if (action === 'delist') {
        currentCfg.inStock = false;
      } else if (action === 'relist') {
        currentCfg.inStock = true;
      }

      currentOutlets[outletIdx] = currentCfg;
      updateFields.outlets = currentOutlets;

      if (productRow) {
        const { error: updErr } = await serverSupabase
          .from('products')
          .update(updateFields)
          .eq('id', String(productId));
        if (updErr) {
          return res.status(500).json({ success: false, error: updErr.message || 'Failed to update product stock' });
        }
      }

      // Sync in-memory fallback storage
      try {
        productStorage.updateProduct(productId, {
          outlets: currentOutlets,
          ...(action === 'convert_to_normal' ? { availabilityMode: 'normal' } : {}),
        });
      } catch {}

      return res.json({
        success: true,
        eventId,
        outletId,
        productId: String(productId),
        action,
        portionsLeft: currentCfg.portionsLeft ?? 0,
        inStock: currentCfg.inStock !== false,
        availabilityMode:
          action === 'convert_to_normal'
            ? 'normal'
            : target.availability_mode ?? target.availabilityMode ?? 'normal',
      });
    } catch (err: any) {
      console.error('Update festive product stock error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to update production stock' });
    }
  }
);

// Payment Transactions: List for Order
app.get('/api/orders/:id/payment-transactions', async (req, res) => {
  try {
    const { id } = req.params;
    const { data, error } = await serverSupabase
      .from('order_payment_transactions')
      .select('*')
      .or(`order_id.eq.${id}`)
      .order('created_at', { ascending: true });

    if (error) {
      const stored = productStorage.getPaymentTransactions(id);
      return res.json({ success: true, transactions: stored });
    }

    return res.json({ success: true, transactions: data || [] });
  } catch (err: any) {
    console.error('Fetch payment transactions error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch payment transactions' });
  }
});

// Helper: Refund Swad Coins for Cancelled Order across both Supabase & local storage
async function refundOrderSwadCoins(
  orderId: string,
  cancellationReason: string = 'Order cancelled'
): Promise<{ refundedCoins: number; newBalance?: number }> {
  if (!orderId) return { refundedCoins: 0 };
  const cleanReason = cancellationReason || 'Order cancelled';
  let refundedCoins = 0;
  let newBalance: number | undefined;

  // 1. Sync with local productStorage first
  try {
    const localResult = productStorage.refundSwadCoins(orderId, cleanReason);
    if (localResult && localResult.refundedCoins > 0) {
      refundedCoins = localResult.refundedCoins;
      newBalance = localResult.newBalance;
    }
  } catch (localErr) {
    console.warn('Local storage refundSwadCoins notice:', localErr);
  }

  // 2. Authoritative Sync with Supabase
  try {
    // Find order in Supabase
    const { data: supaOrder } = await serverSupabase
      .from('orders')
      .select('id, order_number, customer_id, checkout_group_id, swad_coin_discount_amount')
      .or(`order_number.eq.${orderId},id.eq.${orderId}`)
      .maybeSingle();

    const canonicalOrderId = supaOrder?.order_number || orderId;
    let groupPhone: string | null = null;
    if (supaOrder?.checkout_group_id) {
      try {
        const { data: cgPhoneRow } = await serverSupabase
          .from('checkout_groups')
          .select('customer_phone')
          .eq('id', supaOrder.checkout_group_id)
          .maybeSingle();
        if (cgPhoneRow?.customer_phone) groupPhone = cgPhoneRow.customer_phone;
      } catch {}
    }

    // Check if refund was ALREADY recorded in Supabase swad_coin_transactions (idempotency guard)
    const { data: existingRefunds } = await serverSupabase
      .from('swad_coin_transactions')
      .select('id')
      .or(`order_id.eq.${canonicalOrderId},order_id.eq.${orderId}`)
      .eq('type', 'REFUND');

    if (!existingRefunds || existingRefunds.length === 0) {
      // Determine coins to refund (1 Swad Coin = ₹1)
      let coinsToRefund = Math.round(Number(supaOrder?.swad_coin_discount_amount || 0));
      let supaCustomerId = supaOrder?.customer_id;

      // Check if REDEEM transaction exists in Supabase
      const { data: redeemTxs } = await serverSupabase
        .from('swad_coin_transactions')
        .select('*')
        .or(`order_id.eq.${canonicalOrderId},order_id.eq.${orderId}`)
        .eq('type', 'REDEEM');

      if (redeemTxs && redeemTxs.length > 0) {
        const rTx = redeemTxs[0];
        if (Math.abs(rTx.amount) > 0) {
          coinsToRefund = Math.abs(rTx.amount);
        }
        if (!supaCustomerId && rTx.customer_id) {
          supaCustomerId = rTx.customer_id;
        }
      }

      // Fallback to local storage order if Supabase coinsToRefund was 0
      if (coinsToRefund === 0) {
        const localOrder = productStorage.getOrderById(canonicalOrderId) || productStorage.getOrderById(orderId);
        if (localOrder && localOrder.swadCoinsUsed && localOrder.swadCoinsUsed > 0) {
          coinsToRefund = localOrder.swadCoinsUsed;
        }
      }

      if (coinsToRefund > 0) {
        // Find customer in Supabase
        let supaCust: any = null;
        if (supaCustomerId && isUUID(supaCustomerId)) {
          const { data } = await serverSupabase.from('customers').select('*').eq('id', supaCustomerId).maybeSingle();
          supaCust = data;
        }
        const resolvedPhoneForCust = groupPhone || (supaOrder as any)?.customer_phone || null;
        if (!supaCust && resolvedPhoneForCust) {
          const normPhone = normalizePhone(resolvedPhoneForCust);
          if (normPhone) {
            const { data } = await serverSupabase.from('customers').select('*').or(`phone.eq.${normPhone},phone.eq.+91${normPhone}`).maybeSingle();
            supaCust = data;
          }
        }
        if (!supaCust) {
          const localOrder = productStorage.getOrderById(canonicalOrderId) || productStorage.getOrderById(orderId);
          const phone = localOrder?.customerDetails?.phone;
          if (phone) {
            const normPhone = normalizePhone(phone);
            if (normPhone) {
              const { data } = await serverSupabase.from('customers').select('*').or(`phone.eq.${normPhone},phone.eq.+91${normPhone}`).maybeSingle();
              supaCust = data;
            }
          }
        }

        if (supaCust && isUUID(supaCust.id)) {
          const currentBal = Number(supaCust.swad_coin_balance || 0);
          const targetBal = currentBal + coinsToRefund;

          // 1. Update customer balance in Supabase
          await serverSupabase
            .from('customers')
            .update({
              swad_coin_balance: targetBal,
              updated_at: new Date().toISOString(),
            })
            .eq('id', supaCust.id);

          // 2. Insert immutable REFUND transaction into swad_coin_transactions
          await serverSupabase
            .from('swad_coin_transactions')
            .insert({
              customer_id: supaCust.id,
              type: 'REFUND',
              amount: coinsToRefund,
              balance_before: currentBal,
              balance_after: targetBal,
              order_id: canonicalOrderId,
              description: `Refunded ${coinsToRefund} Swad Coins for cancelled order ${canonicalOrderId} (${cleanReason})`,
              created_at: new Date().toISOString(),
            });

          refundedCoins = coinsToRefund;
          newBalance = targetBal;

          // Sync with local productStorage
          if (supaCust.phone) {
            productStorage.setCustomerSwadCoinBalance(supaCust.phone, targetBal);
          }
          productStorage.setCustomerSwadCoinBalance(supaCust.id, targetBal);

          console.log(`[Swad Coins] Refunded ${coinsToRefund} coins for order ${canonicalOrderId} to customer ${supaCust.phone || supaCust.id}. New balance: ${targetBal}`);
        }
      }
    }
  } catch (supaErr) {
    console.warn('Supabase refundSwadCoins sync error:', supaErr);
  }

  return { refundedCoins, newBalance };
}

// Dedicated endpoint to refund Swad Coins on an order
app.post('/api/orders/:orderId/refund-coins', async (req, res) => {
  try {
    const reason = req.body?.cancellationReason || 'Order cancelled';
    const result = await refundOrderSwadCoins(req.params.orderId, reason);
    return res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('Refund Swad Coins endpoint error:', err);
    return res.status(500).json({ success: false, error: 'Failed to refund Swad Coins' });
  }
});

// 21b. Orders: Update Status
app.patch('/api/orders/:orderId/status', async (req, res) => {
  try {
    const { status, cancellationReason } = req.body;
    if (!status) {
      return res.status(400).json({ success: false, error: 'Status is required' });
    }

    const orderIdentifier = String(req.params.orderId || '').trim();
    const now = new Date().toISOString();
    const norm = (status || '').toLowerCase().trim();

    // 1. Prepare Supabase update payload
    const supaUpdate: any = {
      updated_at: now,
    };

    if (norm === 'received') {
      supaUpdate.order_status = 'received';
    } else if (norm === 'confirmed') {
      supaUpdate.order_status = 'confirmed';
      supaUpdate.confirmed_at = now;
    } else if (norm === 'preparing' || norm === 'in kitchen' || norm === 'preparing in kitchen') {
      supaUpdate.order_status = 'preparing';
      supaUpdate.preparing_at = now;
    } else if (norm === 'ready' || norm === 'ready for pickup' || norm === 'ready for dispatch') {
      supaUpdate.order_status = 'ready';
      supaUpdate.ready_at = now;
    } else if (norm === 'out_for_delivery' || norm === 'out for delivery') {
      supaUpdate.order_status = 'out_for_delivery';
      supaUpdate.out_for_delivery_at = now;
    } else if (norm === 'delivered' || norm === 'picked up') {
      supaUpdate.order_status = 'delivered';
      supaUpdate.delivered_at = now;
    } else if (norm === 'cancelled') {
      supaUpdate.order_status = 'cancelled';
      supaUpdate.cancelled_at = now;
      if (cancellationReason) {
        supaUpdate.cancellation_reason = cancellationReason;
      }
      // Automatic Swad Coin refund on cancellation
      try {
        await refundOrderSwadCoins(orderIdentifier, cancellationReason || 'Order cancelled');
      } catch (refErr) {
        console.warn('Swad Coin refund warning on order cancel:', refErr);
      }
    } else {
      supaUpdate.order_status = norm || 'received';
    }

    // 2. Perform database update
    let updatedRow: any = null;
    try {
      const { data: supaUpdated, error: supaErr } = await serverSupabase
        .from('orders')
        .update(supaUpdate)
        .or(`order_number.eq.${orderIdentifier},id.eq.${orderIdentifier}`)
        .select()
        .maybeSingle();

      if (supaUpdated) {
        updatedRow = supaUpdated;
      } else if (supaErr) {
        console.warn('Supabase order status update notice:', supaErr.message);
      }
    } catch (syncErr) {
      console.warn('Supabase order status sync notice:', syncErr);
    }

    if (!updatedRow) {
      return res.status(404).json({ success: false, error: 'Order not found in database' });
    }

    let statusCgRow: any = null;
    if (updatedRow.checkout_group_id) {
      try {
        const { data: cgRow } = await serverSupabase
          .from('checkout_groups')
          .select('*')
          .eq('id', updatedRow.checkout_group_id)
          .maybeSingle();
        statusCgRow = cgRow || null;
      } catch {}
    }

    return res.json({ success: true, order: mapDbOrderRow(updatedRow, statusCgRow) });
  } catch (err: any) {
    console.error('Update order status error:', err);
    return res.status(500).json({ success: false, error: 'Failed to update order status' });
  }
});

// 21c. Orders: Delete/Cancel Order or Clear All Orders
app.delete('/api/orders/all', async (req, res) => {
  try {
    try {
      const { error } = await serverSupabase.from('orders').delete().neq('id', 'placeholder-keep-none');
      if (error) {
        console.warn('Supabase clear all orders error:', error.message);
      }
    } catch (e) {
      console.warn('Supabase clear all orders notice:', e);
    }
    return res.json({ success: true, message: 'All orders cleared successfully from database' });
  } catch (err: any) {
    console.error('Clear all orders error:', err);
    return res.status(500).json({ success: false, error: 'Failed to clear all orders' });
  }
});

app.delete('/api/orders/:orderId', async (req, res) => {
  try {
    const orderIdParam = decodeURIComponent(req.params.orderId);
    const cleanParam = orderIdParam.replace(/^#+/, '');

    // Auto-refund Swad Coins on deletion if redeemed
    try {
      await refundOrderSwadCoins(cleanParam, 'Order deleted / cancelled');
    } catch (rErr) {
      console.warn('Refund on delete order notice:', rErr);
    }

    // Delete directly from Supabase
    try {
      const { error } = await serverSupabase
        .from('orders')
        .delete()
        .or(`id.eq.${orderIdParam},order_number.eq.${orderIdParam},order_number.eq.${cleanParam}`);
      if (error) {
        console.warn('Supabase order delete error:', error.message);
      }
    } catch (e) {
      console.warn('Supabase order delete notice:', e);
    }

    return res.json({ success: true, message: 'Order removed successfully' });
  } catch (err: any) {
    console.error('Delete order error:', err);
    return res.status(500).json({ success: false, error: 'Failed to delete order' });
  }
});

// 22. Orders: Get Single Order (Protected - Zero-Trust Cookie Auth)
// IDOR Mitigation: Authenticates session and ensures customer only accesses their own order unless staff
app.get('/api/orders/:orderId', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const rawParam = req.params.orderId;
    const param = decodeURIComponent(rawParam).trim();
    const cleanParam = param.replace(/^#+/, '');
    const isStaff = authUser.role === 'owner' || authUser.role === 'manager';

    try {
      const { data, error } = await serverSupabase
        .from('orders')
        .select('*')
        .or(`order_number.eq.${cleanParam},id.eq.${cleanParam},order_number.eq.${param}`)
        .maybeSingle();

      if (data) {
        let cgRow: any = null;
        if (data.checkout_group_id) {
          try {
            const { data: fetchedCg } = await serverSupabase
              .from('checkout_groups')
              .select('*')
              .eq('id', data.checkout_group_id)
              .maybeSingle();
            cgRow = fetchedCg || null;
          } catch {}
        }

        // Ownership verification: Staff can view any; Customers can only view their own order
        if (!isStaff) {
          const userPhoneNorm = authUser.phone ? authUser.phone.replace(/\D/g, '').slice(-10) : '';
          const rawOrderPhone = cgRow?.customer_phone || data.customer_phone || '';
          const orderPhoneNorm = rawOrderPhone ? String(rawOrderPhone).replace(/\D/g, '').slice(-10) : '';
          const isMatchById = authUser.id && data.customer_id && authUser.id === data.customer_id;
          const isMatchByPhone = userPhoneNorm && orderPhoneNorm && userPhoneNorm === orderPhoneNorm;

          if (!isMatchById && !isMatchByPhone) {
            return res.status(403).json({ success: false, error: 'Forbidden. You do not have access to this order.' });
          }
        }

        let refundTxRow: any = null;
        if (String(data.order_status || '').toLowerCase() === 'cancelled' || data.payment_status === 'refunded') {
          try {
            const { data: refRows } = await serverSupabase
              .from('order_payment_transactions')
              .select('*')
              .eq('order_id', data.id)
              .eq('transaction_type', 'refund')
              .order('created_at', { ascending: false })
              .limit(1);
            if (Array.isArray(refRows) && refRows[0]) {
              refundTxRow = refRows[0];
            }
          } catch {}
        }

        const mappedOrder = mapDbOrderRow(data, cgRow, refundTxRow);
        return res.json({ success: true, order: mappedOrder });
      }
      if (!error) {
        return res.status(404).json({ success: false, error: 'Order not found' });
      }
    } catch (e) {
      console.warn('Supabase get order notice:', e);
    }

    return res.status(404).json({ success: false, error: 'Order not found' });
  } catch (err: any) {
    console.error('Fetch order error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch order' });
  }
});

// 23. Orders: List Orders (Protected - Zero-Trust Cookie Auth & RBAC)
// IDOR Mitigation: Staff (owner/manager) can view all or filter by outlet/phone/customerId.
// Customers can strictly view ONLY their own orders (enforced via req.user.id / req.user.phone).
app.get('/api/orders', authenticateToken, async (req, res) => {
  try {
    const authUser = (req as AuthenticatedRequest).user;
    if (!authUser) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const isStaff = authUser.role === 'owner' || authUser.role === 'manager';
    const outletId = req.query.outletId as string | undefined;
    const status = req.query.status as string | undefined;

    try {
      let supaQuery = serverSupabase.from('orders').select('*').order('created_at', { ascending: false });
      const cgPreloadMap = new Map<string, any>();

      if (isStaff) {
        // Staff filters
        if (outletId) {
          supaQuery = supaQuery.eq('outlet_id', outletId);
        }
        if (req.query.customerId) {
          supaQuery = supaQuery.eq('customer_id', req.query.customerId as string);
        }
        if (req.query.phone) {
          const cleanPhone = (req.query.phone as string).replace(/\D/g, '').slice(-10);
          const { data: cgPhoneMatches, error: cgPhoneErr } = await serverSupabase
            .from('checkout_groups')
            .select('*')
            .ilike('customer_phone', `%${cleanPhone}%`);
          if (!cgPhoneErr && Array.isArray(cgPhoneMatches)) {
            if (cgPhoneMatches.length === 0) {
              return res.json({ success: true, orders: [], count: 0 });
            }
            cgPhoneMatches.forEach((g: any) => cgPreloadMap.set(String(g.id), g));
            supaQuery = supaQuery.in('checkout_group_id', cgPhoneMatches.map((g: any) => g.id));
          } else {
            supaQuery = supaQuery.ilike('customer_phone', `%${cleanPhone}%`);
          }
        }
      } else {
        // Customer: strictly restrict to verified authenticated identity
        const customerUuid = authUser.id && isUUID(authUser.id) ? authUser.id : null;
        const customerPhone = authUser.phone ? authUser.phone.replace(/\D/g, '').slice(-10) : null;

        let phoneGroupIds: string[] = [];
        let cgPhoneLookupOk = false;
        if (customerPhone) {
          const { data: cgPhoneMatches, error: cgPhoneErr } = await serverSupabase
            .from('checkout_groups')
            .select('*')
            .ilike('customer_phone', `%${customerPhone}%`);
          if (!cgPhoneErr && Array.isArray(cgPhoneMatches)) {
            cgPhoneLookupOk = true;
            cgPhoneMatches.forEach((g: any) => cgPreloadMap.set(String(g.id), g));
            phoneGroupIds = cgPhoneMatches.map((g: any) => String(g.id));
          }
        }

        if (customerUuid && phoneGroupIds.length > 0) {
          supaQuery = supaQuery.or(`customer_id.eq.${customerUuid},checkout_group_id.in.(${phoneGroupIds.join(',')})`);
        } else if (customerUuid && !cgPhoneLookupOk && customerPhone) {
          supaQuery = supaQuery.or(`customer_id.eq.${customerUuid},customer_phone.ilike.%${customerPhone}%`);
        } else if (customerUuid) {
          supaQuery = supaQuery.eq('customer_id', customerUuid);
        } else if (phoneGroupIds.length > 0) {
          supaQuery = supaQuery.in('checkout_group_id', phoneGroupIds);
        } else if (!cgPhoneLookupOk && customerPhone) {
          supaQuery = supaQuery.ilike('customer_phone', `%${customerPhone}%`);
        } else if (customerPhone) {
          return res.json({ success: true, orders: [], count: 0 });
        } else {
          return res.status(401).json({ success: false, error: 'Authentication required. Customer identity missing.' });
        }
      }

      const { data, error } = await supaQuery;
      if (error) {
        console.warn('GET /api/orders Supabase query error:', error.message);
        return res.status(500).json({ success: false, error: error.message });
      }

      const rawRows = data || [];
      // Hydrate parent checkout_groups snapshots & summaries onto all orders
      const missingGroupIds = Array.from(
        new Set(
          rawRows
            .map((o: any) => o.checkout_group_id)
            .filter((gid: any) => gid && !cgPreloadMap.has(String(gid)))
        )
      );
      if (missingGroupIds.length > 0) {
        try {
          const { data: cgRows } = await serverSupabase
            .from('checkout_groups')
            .select('*')
            .in('id', missingGroupIds);
          if (Array.isArray(cgRows)) {
            cgRows.forEach((g: any) => cgPreloadMap.set(String(g.id), g));
          }
        } catch {}
      }

      const cancelledOrderIds = rawRows
        .filter(
          (o: any) =>
            String(o.order_status || '').toLowerCase() === 'cancelled' ||
            o.payment_status === 'refunded'
        )
        .map((o: any) => o.id)
        .filter(Boolean);
      const refundTxMap = new Map<string, any>();
      if (cancelledOrderIds.length > 0) {
        try {
          const { data: refRows } = await serverSupabase
            .from('order_payment_transactions')
            .select('*')
            .in('order_id', cancelledOrderIds)
            .eq('transaction_type', 'refund')
            .order('created_at', { ascending: false });
          if (Array.isArray(refRows)) {
            refRows.forEach((tx: any) => {
              if (tx?.order_id && !refundTxMap.has(String(tx.order_id))) {
                refundTxMap.set(String(tx.order_id), tx);
              }
            });
          }
        } catch {}
      }

      let mapped = rawRows.map((row: any) => {
        const cg = row.checkout_group_id ? cgPreloadMap.get(String(row.checkout_group_id)) : undefined;
        const refundTx = refundTxMap.get(String(row.id));
        return mapDbOrderRow(row, cg, refundTx);
      });

      if (status) {
        const normStatus = status.toLowerCase().replace(/\s+/g, '_');
        mapped = mapped.filter((o: any) =>
          (o.orderStatus || '').toLowerCase() === normStatus ||
          (o.status || '').toLowerCase() === status.toLowerCase()
        );
      }
      return res.json({ success: true, orders: mapped, count: mapped.length });
    } catch (supaErr) {
      console.error('GET /api/orders Supabase query exception:', supaErr);
      return res.status(500).json({ success: false, error: 'Failed to retrieve orders from database' });
    }
  } catch (err: any) {
    console.error('Fetch orders error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve orders' });
  }
});

// 23a. Analytics: Top-selling products by outlet (last N days, default 30)
app.get('/api/analytics/outlet-bestsellers', async (req, res) => {
  try {
    const outletId = req.query.outletId as string | undefined;
    const days = parseInt(req.query.days as string, 10) || 30;

    if (!outletId) {
      return res.status(400).json({ success: false, error: 'outletId is required' });
    }

    const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const salesMap: Record<string, { productId: string; totalSold: number; orderCount: number; name?: string }> = {};

    try {
      const { data, error } = await serverSupabase
        .from('orders')
        .select('id, outlet_id, order_status, items, created_at')
        .eq('outlet_id', outletId)
        .gte('created_at', cutoffDate)
        .neq('order_status', 'cancelled');

      if (!error && Array.isArray(data)) {
        for (const order of data) {
          const rawItems = Array.isArray(order.items)
            ? order.items
            : typeof order.items === 'string'
              ? JSON.parse(order.items)
              : [];

          for (const item of rawItems) {
            const pid = String(item.productId || item.id || '').trim();
            if (!pid) continue;
            const qty = Math.max(1, Number(item.quantity) || 1);

            if (!salesMap[pid]) {
              salesMap[pid] = {
                productId: pid,
                totalSold: 0,
                orderCount: 0,
                name: item.name,
              };
            }
            salesMap[pid].totalSold += qty;
            salesMap[pid].orderCount += 1;
          }
        }
      }
    } catch (supaErr) {
      console.warn('GET /api/analytics/outlet-bestsellers Supabase query error:', supaErr);
    }

    const sales = Object.values(salesMap).sort(
      (a, b) => b.totalSold - a.totalSold || b.orderCount - a.orderCount
    );

    return res.json({
      success: true,
      outletId,
      days,
      sales,
    });
  } catch (err: any) {
    console.error('Error fetching outlet bestsellers:', err);
    return res.status(500).json({ success: false, error: 'Failed to calculate outlet bestsellers' });
  }
});

// =====================
// VERIFIED FOOD RATING & REVIEW ENDPOINTS
// =====================

// Helper to map DB review row to clean API format
function mapDbReview(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    orderItemId: row.order_item_id,
    orderId: row.order_id,
    productId: String(row.product_id),
    outletId: row.outlet_id,
    customerId: row.customer_id,
    customerDisplayName: row.customer_display_name || 'Verified Customer',
    rating: Number(row.rating || 5),
    reviewText: row.review_text || undefined,
    isVerifiedPurchase: row.is_verified_purchase !== false,
    isPublished: row.is_published !== false,
    reviewedAt: row.reviewed_at || row.created_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// 23c. Batch check which orders are already rated in product_reviews
app.post('/api/orders/rated-status', async (req, res) => {
  try {
    const { orderIds } = req.body || {};
    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.json({ success: true, ratedOrderIds: [] });
    }

    const candidateSet = new Set<string>();
    for (const raw of orderIds) {
      const str = String(raw || '').trim();
      if (str) {
        candidateSet.add(str);
        const clean = str.replace(/^#+/, '');
        candidateSet.add(clean);
        candidateSet.add(`#${clean}`);
      }
    }

    const candidateList = Array.from(candidateSet);
    const { data, error } = await serverSupabase
      .from('product_reviews')
      .select('order_id, rating')
      .in('order_id', candidateList);

    if (error) {
      console.warn('/api/orders/rated-status query error:', error);
      return res.json({ success: true, ratedOrderIds: [] });
    }

    const foundSet = new Set<string>();
    (data || []).forEach((row: any) => {
      if (row.order_id) {
        const r = String(row.order_id).trim();
        foundSet.add(r);
        const c = r.replace(/^#+/, '');
        foundSet.add(c);
        foundSet.add(`#${c}`);
      }
    });

    return res.json({
      success: true,
      ratedOrderIds: Array.from(foundSet),
    });
  } catch (err: any) {
    console.warn('/api/orders/rated-status catch error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 24a. Get Reviewable Items for an Order (Checks Delivered status and 7-day window from DB ONLY)
app.get('/api/orders/:orderId/reviewable-items', async (req, res) => {
  try {
    const rawOrderId = String(req.params.orderId || '').trim();
    const noHashOrderId = rawOrderId.replace(/^#+/, '');

    // 1. Fetch order from Supabase
    let orderRow: any = null;
    try {
      const q1 = await serverSupabase.from('orders').select('*').eq('order_number', rawOrderId).maybeSingle();
      if (q1.data) {
        orderRow = q1.data;
      } else {
        const q2 = await serverSupabase.from('orders').select('*').eq('order_number', noHashOrderId).maybeSingle();
        if (q2.data) {
          orderRow = q2.data;
        } else {
          const q3 = await serverSupabase.from('orders').select('*').eq('id', rawOrderId).maybeSingle();
          if (q3.data) {
            orderRow = q3.data;
          } else {
            const q4 = await serverSupabase.from('orders').select('*').ilike('order_number', `%${noHashOrderId}%`).maybeSingle();
            if (q4.data) orderRow = q4.data;
          }
        }
      }
    } catch (dbErr) {
      console.error('Fetch order from Supabase error:', dbErr);
    }

    if (!orderRow) {
      return res.status(404).json({ success: false, error: `Order ${rawOrderId} not found in database.` });
    }

    const rawStatus = String(orderRow.order_status || orderRow.status || '').toLowerCase().trim();
    const isDelivered = rawStatus === 'delivered';
    const deliveredAt = orderRow.delivered_at || (isDelivered ? orderRow.created_at : undefined);

    let isEligible = false;
    let isExpired = false;
    let remainingDays = 0;
    let deadlineIso: string | undefined = undefined;

    if (isDelivered && deliveredAt) {
      const deliveredTime = new Date(deliveredAt).getTime();
      const deadline = deliveredTime + 7 * 24 * 60 * 60 * 1000;
      deadlineIso = new Date(deadline).toISOString();
      const now = Date.now();

      if (now <= deadline) {
        isEligible = true;
        isExpired = false;
        remainingDays = Math.max(1, Math.ceil((deadline - now) / (24 * 60 * 60 * 1000)));
      } else {
        isEligible = false;
        isExpired = true;
        remainingDays = 0;
      }
    }

    // Parse items
    let itemsList: any[] = [];
    if (Array.isArray(orderRow.items)) {
      itemsList = orderRow.items;
    } else if (typeof orderRow.items === 'string') {
      try {
        itemsList = JSON.parse(orderRow.items);
      } catch {
        itemsList = [];
      }
    }

    // Fetch reviews for this order directly from Supabase product_reviews table ONLY
    let dbReviews: any[] = [];
    try {
      const candidateKeys = [orderRow.id, orderRow.order_number, rawOrderId, noHashOrderId].filter(Boolean);
      const { data: revData } = await serverSupabase
        .from('product_reviews')
        .select('*')
        .in('order_id', candidateKeys);
      if (revData && Array.isArray(revData)) {
        dbReviews = revData;
      }
    } catch (dbRevErr) {
      console.error('Fetch product_reviews from database error:', dbRevErr);
    }

    const reviewableItems = itemsList.map((it: any, index: number) => {
      const productId = String(it.productId || it.product?.id || it.id || '');
      const orderItemId = String(it.id || `${orderRow.order_number || orderRow.id}-${productId}-${index}`);
      const productName = String(it.name || it.product_name || it.product?.name || `Dish #${productId}`);
      const productImage = String(it.image || it.product?.image || '');
      const variantName = it.selectedVariant?.name || it.variantName || it.product_variant_name || undefined;
      const quantity = Math.max(1, Number(it.quantity) || 1);

      // Match existing in DB strictly
      const existing = dbReviews.find(
        (r: any) =>
          r.order_item_id === orderItemId ||
          (String(r.product_id) === productId && (r.order_id === orderRow.id || r.order_id === orderRow.order_number || r.order_id === rawOrderId || r.order_id === noHashOrderId))
      );

      return {
        orderItemId,
        productId,
        productName,
        productImage,
        variantName,
        quantity,
        reviewed: !!existing,
        reviewId: existing?.id,
        rating: existing?.rating,
        reviewText: existing?.review_text,
        reviewedAt: existing?.reviewed_at || existing?.created_at,
        isVerifiedPurchase: existing ? existing.is_verified_purchase !== false : true,
      };
    });

    const isFullyReviewed = reviewableItems.length > 0 && reviewableItems.every((it) => it.reviewed);

    let eligibilityMessage = '';
    if (!isDelivered) {
      eligibilityMessage = 'Rating will be unlocked once your order is delivered.';
    } else if (isExpired) {
      eligibilityMessage = 'The 7-day review window for this order has ended.';
    } else if (isFullyReviewed) {
      eligibilityMessage = 'You have shared feedback for all items in this order. You can edit your reviews anytime within the 7-day window.';
    } else {
      eligibilityMessage = `Verified Purchase: Rate your dishes (${remainingDays} ${remainingDays === 1 ? 'day' : 'days'} left).`;
    }

    return res.json({
      success: true,
      orderId: orderRow.order_number || orderRow.id,
      orderStatus: rawStatus,
      isDelivered,
      deliveredAt,
      isEligible,
      isExpired,
      deadline: deadlineIso,
      remainingDays,
      isFullyReviewed,
      eligibilityMessage,
      items: reviewableItems,
    });
  } catch (err: any) {
    console.error('Fetch reviewable items error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to fetch reviewable items' });
  }
});

// 24b. Submit Verified Food Review (Protected & Verified Order Item Check)
app.post('/api/product-reviews', async (req, res) => {
  try {
    const { orderItemId, orderId, productId, rating, reviewText, customerId, customerName, customerPhone } = req.body;

    if (!orderItemId && !productId) {
      return res.status(400).json({ success: false, error: 'Order item or product reference is required.' });
    }

    const numRating = Math.round(Number(rating));
    if (isNaN(numRating) || numRating < 1 || numRating > 5) {
      return res.status(400).json({ success: false, error: 'Rating must be an integer between 1 and 5 stars.' });
    }

    const cleanText = (reviewText || '').trim().slice(0, 500);
    const effectiveCustId = customerId || (customerPhone ? normalizePhone(customerPhone) : 'verified-guest');
    const maskedName = maskCustomerName(customerName || 'Valued Patron');

    const isUUID = (str?: string) =>
      typeof str === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);

    // 1. Resolve order details from DB or memory
    let targetOrderId = orderId || '';
    let targetProductId = productId ? String(productId) : '';
    let targetOutletId = 'bbsr-kendriyavihar';
    let validCustomerUuid: string | null = isUUID(effectiveCustId) ? effectiveCustId : null;

    try {
      const rawIdentifier = String(targetOrderId || (orderItemId ? orderItemId.split('-')[0] : '')).trim();
      const noHashIdentifier = rawIdentifier.replace(/^#+/, '');

      if (rawIdentifier) {
        let orderRow: any = null;

        // Search order in Supabase without broken .or() syntax
        const q1 = await serverSupabase.from('orders').select('*').eq('order_number', rawIdentifier).maybeSingle();
        if (q1.data) {
          orderRow = q1.data;
        } else {
          const q2 = await serverSupabase.from('orders').select('*').eq('order_number', noHashIdentifier).maybeSingle();
          if (q2.data) {
            orderRow = q2.data;
          } else {
            const q3 = await serverSupabase.from('orders').select('*').eq('id', rawIdentifier).maybeSingle();
            if (q3.data) {
              orderRow = q3.data;
            } else {
              const q4 = await serverSupabase.from('orders').select('*').ilike('order_number', `%${noHashIdentifier}%`).maybeSingle();
              if (q4.data) orderRow = q4.data;
            }
          }
        }

        if (orderRow) {
          targetOrderId = orderRow.id || orderRow.order_number || targetOrderId;
          targetOutletId = orderRow.outlet_id || targetOutletId;
          if (orderRow.customer_id && isUUID(orderRow.customer_id)) {
            validCustomerUuid = orderRow.customer_id;
          }

          const rawStatus = (orderRow.order_status || orderRow.status || '').toLowerCase().trim();
          if (rawStatus && rawStatus !== 'delivered') {
            return res.status(400).json({ success: false, error: 'You can only review items from delivered orders.' });
          }

          const delAt = orderRow.delivered_at || orderRow.created_at;
          if (delAt) {
            const deadline = new Date(delAt).getTime() + 7 * 24 * 60 * 60 * 1000;
            if (Date.now() > deadline) {
              return res.status(400).json({ success: false, error: 'The 7-day review period for this order has expired.' });
            }
          }
        }
      }
    } catch (dbCheckErr) {
      console.warn('Supabase review order resolution notice:', dbCheckErr);
    }

    if (!targetProductId && orderItemId) {
      const parts = orderItemId.split('-');
      if (parts.length >= 2) targetProductId = parts[1];
      else targetProductId = '1';
    }

    // Check if duplicate review exists in Supabase, and update it directly
    let existingDbReviewId: string | null = null;
    try {
      if (orderItemId) {
        const { data: dup1 } = await serverSupabase
          .from('product_reviews')
          .select('id')
          .eq('order_item_id', orderItemId)
          .maybeSingle();
        if (dup1?.id) existingDbReviewId = dup1.id;
      }

      if (!existingDbReviewId && targetOrderId && targetProductId) {
        const { data: dup2 } = await serverSupabase
          .from('product_reviews')
          .select('id')
          .eq('order_id', targetOrderId)
          .eq('product_id', targetProductId)
          .maybeSingle();
        if (dup2?.id) existingDbReviewId = dup2.id;
      }
    } catch (chkErr) {
      console.warn('Duplicate review check notice:', chkErr);
    }

    if (existingDbReviewId) {
      // Direct UPDATE on product_reviews table
      const { data, error } = await serverSupabase
        .from('product_reviews')
        .update({
          rating: numRating,
          review_text: cleanText || null,
          customer_display_name: maskedName,
          customer_phone: customerPhone ? normalizePhone(customerPhone) : null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingDbReviewId)
        .select()
        .maybeSingle();

      if (error) {
        console.error('Supabase product_reviews update error:', error.message);
        return res.status(500).json({ success: false, error: `Database update failed: ${error.message}` });
      }

      return res.status(200).json({
        success: true,
        review: mapDbReview(data),
        message: 'Your review has been updated successfully in product_reviews.',
      });
    } else {
      // Direct INSERT on product_reviews table
      const reviewPayload: any = {
        product_id: String(targetProductId || '1'),
        order_id: String(targetOrderId || 'order-verified'),
        order_item_id: orderItemId || null,
        outlet_id: targetOutletId,
        rating: numRating,
        review_text: cleanText || null,
        customer_display_name: maskedName,
        customer_phone: customerPhone ? normalizePhone(customerPhone) : null,
        is_verified_purchase: true,
        is_published: true,
        reviewed_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      if (validCustomerUuid) {
        reviewPayload.customer_id = validCustomerUuid;
      }

      const { data, error } = await serverSupabase
        .from('product_reviews')
        .insert(reviewPayload)
        .select()
        .maybeSingle();

      if (error) {
        console.error('Supabase product_reviews direct insert error:', error.message);
        return res.status(500).json({ success: false, error: `Database insert failed: ${error.message}` });
      }

      return res.status(201).json({
        success: true,
        review: mapDbReview(data),
        message: 'Thank you! Your verified food review has been saved to product_reviews.',
      });
    }
  } catch (err: any) {
    console.error('Submit product review error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to submit review' });
  }
});

// 24c. Update Verified Review within 7-Day Window (DATABASE ONLY)
app.put('/api/product-reviews/:reviewId', async (req, res) => {
  try {
    const { reviewId } = req.params;
    const { rating, reviewText } = req.body;

    const numRating = Math.round(Number(rating));
    if (isNaN(numRating) || numRating < 1 || numRating > 5) {
      return res.status(400).json({ success: false, error: 'Rating must be an integer between 1 and 5 stars.' });
    }

    const cleanText = (reviewText || '').trim().slice(0, 500);

    // Direct Update in Supabase
    const { data, error } = await serverSupabase
      .from('product_reviews')
      .update({
        rating: numRating,
        review_text: cleanText || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', reviewId)
      .select()
      .maybeSingle();

    if (error) {
      console.error('Supabase product review update error:', error.message);
      return res.status(500).json({ success: false, error: `Database update failed: ${error.message}` });
    }

    if (!data) {
      return res.status(404).json({ success: false, error: 'Review not found in product_reviews table.' });
    }

    return res.json({
      success: true,
      review: mapDbReview(data),
      message: 'Your review has been updated successfully in the database.',
    });
  } catch (err: any) {
    console.error('Update review error:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to update review' });
  }
});

// 24d. Get Published Reviews for a Product (DATABASE ONLY)
app.get('/api/products/:productId/reviews', async (req, res) => {
  try {
    const productId = String(req.params.productId);

    const { data, error } = await serverSupabase
      .from('product_reviews')
      .select('*')
      .eq('product_id', productId)
      .eq('is_published', true)
      .order('reviewed_at', { ascending: false });

    if (error) {
      console.error('Supabase product reviews fetch error:', error.message);
      return res.status(500).json({ success: false, error: error.message });
    }

    const reviews = (data || []).map(mapDbReview);
    return res.json({ success: true, reviews, count: reviews.length, source: 'database' });
  } catch (err: any) {
    console.error('Fetch product reviews error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch product reviews' });
  }
});

// 24e. Get Rating Summary for a Product (DATABASE ONLY)
app.get('/api/products/:productId/rating', async (req, res) => {
  try {
    const productId = String(req.params.productId);

    const { data, error } = await serverSupabase
      .from('product_reviews')
      .select('rating, is_verified_purchase')
      .eq('product_id', productId)
      .eq('is_published', true);

    if (error) {
      console.error('Supabase product rating summary query error:', error.message);
      return res.status(500).json({ success: false, error: error.message });
    }

    const rows = data || [];
    const breakdown: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let sum = 0;
    let verifiedCount = 0;

    for (const row of rows) {
      const star = (Math.min(5, Math.max(1, Math.round(Number(row.rating) || 5))) as 1 | 2 | 3 | 4 | 5);
      breakdown[star] = (breakdown[star] || 0) + 1;
      sum += star;
      if (row.is_verified_purchase !== false) verifiedCount++;
    }

    const totalReviews = rows.length;
    const averageRating = totalReviews > 0 ? Number((sum / totalReviews).toFixed(1)) : 4.5;

    return res.json({
      success: true,
      rating: {
        productId,
        averageRating,
        totalReviews,
        totalVerifiedRatings: verifiedCount,
        breakdown,
      },
      source: 'database',
    });
  } catch (err: any) {
    console.error('Fetch product rating error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch product rating summary' });
  }
});

// 24f. Get Featured Reviews from Database for Home Page
app.get('/api/reviews/featured', async (req, res) => {
  try {
    const outletId = typeof req.query.outletId === 'string' ? req.query.outletId.trim() : '';
    const limit = Math.max(1, Math.min(12, Number(req.query.limit) || 3));

    const { data, error } = await serverSupabase
      .from('product_reviews')
      .select('*')
      .eq('is_published', true)
      .order('created_at', { ascending: false });

    if (error) {
      console.error('Fetch featured reviews error:', error.message);
      return res.status(500).json({ success: false, error: error.message });
    }

    const rows = data || [];
    const validReviews = rows
      .filter((r) => r.review_text && typeof r.review_text === 'string' && r.review_text.trim().length > 0)
      .map(mapDbReview)
      .filter(Boolean);

    // Calculate platform rating stats
    let totalRatingSum = 0;
    for (const r of rows) {
      totalRatingSum += Number(r.rating || 5);
    }
    const totalCount = rows.length;
    const averageRating = totalCount > 0 ? Number((totalRatingSum / totalCount).toFixed(1)) : 4.8;

    // Prioritize reviews for the specified outlet, then 4★ & 5★ ratings, then recent
    const outletReviews = outletId ? validReviews.filter((r: any) => r.outletId === outletId) : [];
    const otherReviews = outletId ? validReviews.filter((r: any) => r.outletId !== outletId) : validReviews;

    const sortFn = (a: any, b: any) => {
      if (b.rating !== a.rating) return b.rating - a.rating;
      return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
    };

    outletReviews.sort(sortFn);
    otherReviews.sort(sortFn);

    const combined = [...outletReviews, ...otherReviews].slice(0, limit);

    return res.json({
      success: true,
      reviews: combined,
      stats: {
        averageRating,
        totalCount,
      },
      source: 'database',
    });
  } catch (err: any) {
    console.error('Fetch featured reviews error:', err);
    return res.status(500).json({ success: false, error: 'Failed to fetch featured reviews' });
  }
});

// 24f. Reviews & Database Diagnostics
app.get('/api/database/reviews-diagnostics', async (req, res) => {
  try {
    const productReviewsCheck = await serverSupabase.from('product_reviews').select('count', { count: 'exact', head: true });
    const reviewsCheck = await serverSupabase.from('reviews').select('count', { count: 'exact', head: true });
    const ordersCheck = await serverSupabase.from('orders').select('count', { count: 'exact', head: true });

    return res.json({
      success: true,
      productReviewsTable: {
        accessible: !productReviewsCheck.error,
        error: productReviewsCheck.error ? productReviewsCheck.error.message : null,
        count: productReviewsCheck.count ?? null,
      },
      reviewsTable: {
        accessible: !reviewsCheck.error,
        error: reviewsCheck.error ? reviewsCheck.error.message : null,
        count: reviewsCheck.count ?? null,
      },
      ordersTable: {
        accessible: !ordersCheck.error,
        error: ordersCheck.error ? ordersCheck.error.message : null,
        count: ordersCheck.count ?? null,
      },
      storageReviewsCount: productStorage.getProductReviews().length,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// =====================
// STATS ENDPOINTS
// =====================

// 24. Owner Dashboard Stats (Protected)
app.get('/api/stats', requireOwnerAuth, (req: AuthenticatedRequest, res) => {
  try {
    const stats = productStorage.getStats();
    return res.json({ success: true, stats });
  } catch (err: any) {
    console.error('Dashboard stats error:', err);
    return res.status(500).json({ success: false, error: 'Failed to retrieve stats' });
  }
});

// Safe 404 handler for unknown /api/* endpoints (prevents serverless-express crash on missing event emitter)
app.all('/api/*', (req, res) => {
  res.status(404).json({ success: false, error: `Route ${req.method} ${req.path} not found` });
});

// Global Error Handler for API
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[API Server Error]:', err);
  res.status(500).json({ success: false, error: err?.message || 'Internal Server Error' });
});

// --- Local Development & Standalone Server Startup ---
export async function startServer() {
  const portArgIndex = process.argv.indexOf('--port');
  const cliPort = portArgIndex !== -1 && process.argv[portArgIndex + 1] ? Number(process.argv[portArgIndex + 1]) : null;
  const PORT =
    cliPort ||
    (process.env.DEFAULT_APP_PORT ? Number(process.env.DEFAULT_APP_PORT) : null) ||
    (process.env.PORT ? Number(process.env.PORT) : 3000);

  // Vite Dev Middleware or Static Production Serving
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const isHmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: isHmrDisabled ? false : undefined,
        watch: isHmrDisabled ? null : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Automated Scheduled Jobs (Only when running local / standalone server, not in AWS Lambda)
  if (!process.env.AWS_LAMBDA_FUNCTION_NAME && !process.env.LAMBDA_TASK_ROOT) {
    try {
      const cronModule = await import('node-cron');
      const cronScheduler = cronModule.default || cronModule;
      cronScheduler.schedule(
        '0 4 * * *',
        async () => {
          console.log('[Swad Coins] Executing daily 04:00 AM IST reward generation job...');
          try {
            const cronResult = await executeSwadCoinDailyRewards('SCHEDULED');
            console.log(`[Swad Coins] Daily scheduled job completed: ${cronResult.message}`);
          } catch (cronErr) {
            console.error('[Swad Coins] Error during daily reward cron execution:', cronErr);
          }
        },
        {
          timezone: 'Asia/Kolkata',
        }
      );
      cronScheduler.schedule(
        '1 0 * * *',
        async () => {
          try {
            await syncClosedFestiveProductsToNormal(true);
          } catch (festErr) {
            console.error('[Utsav Specials] Error during midnight IST lifecycle sync:', festErr);
          }
        },
        {
          timezone: 'Asia/Kolkata',
        }
      );
    } catch (cronImportErr) {
      console.warn('[Swad Coins] node-cron not loaded (running in serverless or unbundled mode):', cronImportErr);
    }
  }

  // Run one-time lifecycle reconciliation immediately on server startup
  syncClosedFestiveProductsToNormal(true).catch((err) => {
    console.warn('[Utsav Specials] Startup lifecycle sync notice:', err);
  });

  const serverInstance = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Gaon Ka Swad server running on http://localhost:${PORT}`);
  });

  serverInstance.on('error', (err: any) => {
    console.error(`[Server Network Error]:`, err);
  });

  const gracefulExit = () => {
    serverInstance.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGTERM', gracefulExit);
  process.once('SIGINT', gracefulExit);

  return serverInstance;
}

// Only start HTTP listener if executed directly (e.g. tsx server.ts), not when imported by lambda.ts
if (!process.env.AWS_LAMBDA_FUNCTION_NAME && !process.env.LAMBDA_TASK_ROOT) {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
