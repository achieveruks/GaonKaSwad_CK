import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { Customer, CustomerAddress } from '../types';
import {
  fetchSupabaseCustomerByPhone,
  fetchSupabaseCustomerAddresses,
  insertSupabaseCustomerAddress,
  updateSupabaseCustomerAddress,
  deleteSupabaseCustomerAddress,
  upsertSupabaseCustomer,
  upsertSupabaseCustomerAddress,
  generateAndSaveSupabaseOtp,
  verifySupabaseOtp,
  mapDbCustomerToCustomer,
} from '../lib/supabaseService';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { setStoredCustomerToken, getCustomerAuthHeaders } from '../lib/swadCoinService';

interface CustomerContextType {
  customer: Customer | null;
  defaultAddress: CustomerAddress | null;
  savedAddresses: CustomerAddress[];
  isCustomerLoggedIn: boolean;
  isWelcomeDiscountEligible: boolean;
  isOtpModalOpen: boolean;
  otpModalPhone: string;
  otpModalMode: 'signin' | 'create_account' | 'verify_review' | 'direct_otp' | 'signin_otp';
  otpModalExtraData?: { fullName?: string; email?: string };
  otpModalOnSuccess?: (customer: Customer | null, address: CustomerAddress | null) => void;
  openOtpModal: (
    phone: string,
    mode: 'signin' | 'create_account' | 'verify_review' | 'direct_otp' | 'signin_otp',
    onSuccess?: (customer: Customer | null, address: CustomerAddress | null) => void,
    extraData?: { fullName?: string; email?: string }
  ) => void;
  closeOtpModal: () => void;
  sendOtp: (phone: string) => Promise<{ success: boolean; exists: boolean; message?: string; error?: string; code?: string; retryAfter?: number }>;
  verifyOtp: (
    phone: string,
    otp: string,
    extraData?: { fullName?: string; email?: string }
  ) => Promise<{
    success: boolean;
    error?: string;
    code?: string;
    retryAfter?: number;
    customer?: Customer | null;
    defaultAddress?: CustomerAddress | null;
    welcomeDiscountEligible?: boolean;
    isNewCustomer?: boolean;
  }>;
  lookupCustomer: (phone: string) => Promise<{
    exists: boolean;
    customer?: Customer | null;
    defaultAddress?: CustomerAddress | null;
    welcomeDiscountEligible?: boolean;
  }>;
  refreshCustomerProfile: (optPhone?: string) => Promise<Customer | null>;
  fetchCustomerAddresses: (customerId?: string, phone?: string) => Promise<CustomerAddress[]>;
  saveNewAddress: (
    addressData: Partial<CustomerAddress>,
    customerId?: string,
    phone?: string
  ) => Promise<CustomerAddress | null>;
  updateAddress: (
    addressId: string,
    addressData: Partial<CustomerAddress>,
    customerId?: string,
    phone?: string
  ) => Promise<CustomerAddress | null>;
  deleteAddress: (addressId: string, customerId?: string, phone?: string) => Promise<boolean>;
  setAddressAsDefault: (addressId: string, customerId?: string, phone?: string) => Promise<boolean>;
  setDefaultDeliveryAddress: (address: CustomerAddress) => void;
  saveProfile: (data: {
    phone: string;
    fullName?: string;
    email?: string;
    marketingConsent?: boolean;
    address?: Partial<CustomerAddress>;
  }) => Promise<{
    success: boolean;
    customer?: Customer;
    address?: CustomerAddress | null;
    error?: string;
  }>;
  logoutCustomer: () => void;
  checkReviewEligibility: (
    productId: string | number,
    phoneOrId?: string
  ) => Promise<{ eligible: boolean; orderId?: string; message?: string }>;
  submitVerifiedReview: (data: {
    productId: string | number;
    userName: string;
    userLocation?: string;
    rating: number;
    comment: string;
    phone?: string;
    customerId?: string;
    orderId?: string;
  }) => Promise<{ success: boolean; message?: string; error?: string; product?: any; review?: any }>;
}

const CustomerContext = createContext<CustomerContextType | undefined>(undefined);

const STORAGE_KEY_CUSTOMER = 'swadclick_customer_v1';

// Helper to deduplicate address arrays by ID and normalized text
const deduplicateAddresses = (addresses: CustomerAddress[]): CustomerAddress[] => {
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const result: CustomerAddress[] = [];

  for (const addr of addresses) {
    if (!addr) continue;
    const addrId = String(addr.id || '').trim();
    const key = `${(addr.fullAddress || '').trim().toLowerCase()}|${(addr.pincode || '').trim()}`;

    if (addrId && seenIds.has(addrId)) continue;
    if (key && seenKeys.has(key)) continue;

    if (addrId) seenIds.add(addrId);
    if (key) seenKeys.add(key);
    result.push(addr);
  }
  return result;
};

export const CustomerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [customer, setCustomer] = useState<Customer | null>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_CUSTOMER);
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  // Default address is loaded dynamically from database only (no localStorage)
  const [defaultAddress, setDefaultAddress] = useState<CustomerAddress | null>(null);

  // Saved addresses are loaded directly from the database (no caching)
  const [savedAddresses, setSavedAddresses] = useState<CustomerAddress[]>([]);

  // Clear any legacy client-side address cache from previous app versions
  useEffect(() => {
    try {
      localStorage.removeItem('swadclick_cust_address_v1');
      localStorage.removeItem('swadclick_cust_all_addresses_v1');
      localStorage.removeItem('swadclick_address_cache');
    } catch {}
  }, []);

  const [isWelcomeDiscountEligible, setIsWelcomeDiscountEligible] = useState<boolean>(() => {
    if (!customer) return true;
    return !customer.welcomeDiscountUsed;
  });

  // Modal State
  const [isOtpModalOpen, setIsOtpModalOpen] = useState(false);
  const [otpModalPhone, setOtpModalPhone] = useState('');
  const [otpModalMode, setOtpModalMode] = useState<'signin' | 'create_account' | 'verify_review' | 'direct_otp' | 'signin_otp'>('signin');
  const [otpModalExtraData, setOtpModalExtraData] = useState<{ fullName?: string; email?: string } | undefined>(undefined);
  const [otpModalCallback, setOtpModalCallback] = useState<
    ((cust: Customer | null, addr: CustomerAddress | null) => void) | undefined
  >(undefined);

  useEffect(() => {
    try {
      if (customer) {
        const minimalCustomer = {
          id: customer.id,
          phone: customer.phone,
          fullName: customer.fullName,
          ...(customer.email ? { email: customer.email } : {}),
          welcomeDiscountUsed: !!customer.welcomeDiscountUsed,
          marketingConsent: !!customer.marketingConsent,
        };
        localStorage.setItem(STORAGE_KEY_CUSTOMER, JSON.stringify(minimalCustomer));
        setIsWelcomeDiscountEligible(!customer.welcomeDiscountUsed);
      } else {
        localStorage.removeItem(STORAGE_KEY_CUSTOMER);
        setIsWelcomeDiscountEligible(true);
      }
    } catch {}
  }, [customer]);

  // Synchronize customer profile directly from database (mount, tab focus, or manual trigger)
  const refreshCustomerProfile = useCallback(async (optPhone?: string): Promise<Customer | null> => {
    const targetPhone = (optPhone || customer?.phone || '').replace(/\D/g, '').slice(-10);
    if (!targetPhone || targetPhone.length !== 10) return null;

    try {
      if (isSupabaseConfigured()) {
        const { customer: dbCust, defaultAddress: dbAddr } = await fetchSupabaseCustomerByPhone(targetPhone);
        if (dbCust) {
          setCustomer((prev) => {
            // Check if there are meaningful differences to avoid redundant state updates
            if (
              !prev ||
              prev.id !== dbCust.id ||
              prev.fullName !== dbCust.fullName ||
              prev.email !== dbCust.email ||
              prev.welcomeDiscountUsed !== dbCust.welcomeDiscountUsed
            ) {
              return dbCust;
            }
            return prev;
          });
          if (dbAddr) {
            setDefaultAddress((prev) => (prev?.id === dbAddr.id ? prev : dbAddr));
          }
          return dbCust;
        }
      }
    } catch (err) {
      console.warn('refreshCustomerProfile error:', err);
    }
    return null;
  }, [customer?.phone]);

  // 1. Initial Mount & Tab Visibility Revalidation (handles past updates made on other devices)
  useEffect(() => {
    // Immediate check on mount if a customer is present
    if (customer?.phone) {
      refreshCustomerProfile(customer.phone);
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && customer?.phone) {
        refreshCustomerProfile(customer.phone);
      }
    };

    window.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleVisibilityChange);
    return () => {
      window.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleVisibilityChange);
    };
  }, [customer?.phone, refreshCustomerProfile]);

  // 2. Supabase Realtime Subscription (handles live concurrent updates made on other devices/admin)
  useEffect(() => {
    if (!isSupabaseConfigured() || !customer?.id) return;

    const custId = customer.id;
    const channelName = `realtime-customer-${custId}`;

    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'customers',
          filter: `id=eq.${custId}`,
        },
        (payload: any) => {
          if (payload.new) {
            const updated = mapDbCustomerToCustomer(payload.new);
            setCustomer((prev) => {
              if (
                !prev ||
                prev.fullName !== updated.fullName ||
                prev.email !== updated.email ||
                prev.welcomeDiscountUsed !== updated.welcomeDiscountUsed
              ) {
                return { ...prev, ...updated };
              }
              return prev;
            });
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [customer?.id]);

  // Load customer addresses directly from database (always fresh, zero client cache)
  const fetchCustomerAddresses = useCallback(async (customerId?: string, phone?: string): Promise<CustomerAddress[]> => {
    const targetCustId = customerId || customer?.id;
    const targetPhone = phone || customer?.phone;

    if (!targetCustId && !targetPhone) {
      setSavedAddresses([]);
      setDefaultAddress(null);
      return [];
    }

    try {
      // 1. Direct Supabase fetch if configured
      if (isSupabaseConfigured()) {
        try {
          let supaCustUuid = targetCustId;
          // If custId is not a UUID, try to resolve via phone first
          if (!supaCustUuid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(supaCustUuid)) {
            if (targetPhone) {
              const norm = targetPhone.replace(/\D/g, '').slice(-10);
              const { customer: foundCust } = await fetchSupabaseCustomerByPhone(norm);
              if (foundCust?.id) {
                supaCustUuid = foundCust.id;
              }
            }
          }

          if (supaCustUuid && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(supaCustUuid)) {
            const addrs = await fetchSupabaseCustomerAddresses(supaCustUuid);
            const unique = deduplicateAddresses(addrs || []);
            setSavedAddresses(unique);
            if (unique.length > 0) {
              setDefaultAddress((prev) => {
                if (prev?.id) {
                  const match = unique.find((a) => a.id === prev.id);
                  if (match) return match;
                }
                return unique.find((a) => a.isDefault) || unique[0];
              });
            } else {
              setDefaultAddress(null);
            }
            return unique;
          }
        } catch (e) {
          console.warn('Supabase fetchCustomerAddresses warning:', e);
        }
      }

      // 2. Server API query with cache-busting timestamp (Customer identity resolved strictly via session cookie)
      const res = await fetch(`/api/customers/addresses?_t=${Date.now()}`, {
        credentials: 'same-origin',
        headers: getCustomerAuthHeaders({ 'Cache-Control': 'no-cache' }),
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.addresses)) {
        const unique = deduplicateAddresses(data.addresses);
        setSavedAddresses(unique);
        if (unique.length > 0) {
          setDefaultAddress((prev) => {
            if (prev?.id) {
              const match = unique.find((a) => a.id === prev.id);
              if (match) return match;
            }
            return unique.find((a) => a.isDefault) || unique[0];
          });
        } else {
          setDefaultAddress(null);
        }
        return unique;
      }
    } catch (err) {
      console.warn('Failed to fetch customer addresses:', err);
    }
    return [];
  }, [customer?.id, customer?.phone]);

  useEffect(() => {
    if (customer?.id || customer?.phone) {
      fetchCustomerAddresses(customer?.id, customer?.phone);
    }
  }, [customer?.id, customer?.phone, fetchCustomerAddresses]);

  const saveNewAddress = async (
    addressData: Partial<CustomerAddress>,
    optCustId?: string,
    optPhone?: string
  ): Promise<CustomerAddress | null> => {
    const custId = optCustId || customer?.id;
    const phone = optPhone || customer?.phone;

    let savedAddr: CustomerAddress | null = null;

    // 1. Direct Supabase insert if configured & customerId is a valid UUID
    if (
      isSupabaseConfigured() &&
      custId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(custId)
    ) {
      try {
        savedAddr = await insertSupabaseCustomerAddress(custId, addressData);
      } catch (err) {
        console.warn('Direct Supabase saveNewAddress error, falling back to server API:', err);
      }
    }

    // 2. Server API fallback if direct Supabase insert didn't complete
    if (!savedAddr) {
      try {
        const res = await fetch('/api/customers/addresses', {
          method: 'POST',
          credentials: 'same-origin',
          headers: getCustomerAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            customerId: custId,
            phone,
            address: addressData,
          }),
        });
        const data = await res.json();
        if (data.success && data.address) {
          savedAddr = data.address;
        } else if (data.error) {
          console.warn('Server saveNewAddress error message:', data.error);
        }
      } catch (err) {
        console.warn('Server saveNewAddress network error:', err);
      }
    }

    // 3. Immediately re-fetch all addresses fresh from database
    await fetchCustomerAddresses(custId, phone);

    if (savedAddr && (savedAddr.isDefault || !defaultAddress)) {
      setDefaultAddress(savedAddr);
    }

    return savedAddr;
  };

  const updateAddress = async (
    addressId: string,
    addressData: Partial<CustomerAddress>,
    optCustId?: string,
    optPhone?: string
  ): Promise<CustomerAddress | null> => {
    const custId = optCustId || customer?.id;
    const phone = optPhone || customer?.phone;

    let updatedAddr: CustomerAddress | null = null;

    if (isSupabaseConfigured() && addressId && !addressId.startsWith('addr-')) {
      try {
        updatedAddr = await updateSupabaseCustomerAddress(addressId, addressData);
      } catch (err) {
        console.warn('Direct Supabase updateAddress error:', err);
      }
    }

    if (!updatedAddr) {
      try {
        const res = await fetch(`/api/customers/addresses/${encodeURIComponent(addressId)}`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: getCustomerAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ address: addressData }),
        });
        const data = await res.json();
        if (data.success && data.address) {
          updatedAddr = data.address;
        }
      } catch (err) {
        console.warn('Server updateAddress error:', err);
      }
    }

    // Immediately re-fetch fresh state from the database
    await fetchCustomerAddresses(custId, phone);

    if (updatedAddr && defaultAddress?.id === addressId) {
      setDefaultAddress(updatedAddr);
    }

    return updatedAddr;
  };

  const deleteAddress = async (
    addressId: string,
    optCustId?: string,
    optPhone?: string
  ): Promise<boolean> => {
    const custId = optCustId || customer?.id;
    const phone = optPhone || customer?.phone;

    let success = false;

    if (isSupabaseConfigured() && addressId && !addressId.startsWith('addr-')) {
      try {
        success = await deleteSupabaseCustomerAddress(addressId);
      } catch (err) {
        console.warn('Direct Supabase deleteAddress error:', err);
      }
    }

    if (!success) {
      try {
        const res = await fetch(`/api/customers/addresses/${encodeURIComponent(addressId)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
          headers: getCustomerAuthHeaders(),
        });
        const data = await res.json();
        if (data.success) {
          success = true;
        }
      } catch (err) {
        console.warn('Server deleteAddress error:', err);
      }
    }

    // Always fetch fresh list directly from database after deletion
    await fetchCustomerAddresses(custId, phone);

    return success;
  };

  const setAddressAsDefault = async (
    addressId: string,
    optCustId?: string,
    optPhone?: string
  ): Promise<boolean> => {
    const custId = optCustId || customer?.id;
    const phone = optPhone || customer?.phone;

    try {
      const updated = await updateAddress(addressId, { isDefault: true }, custId, phone);
      if (updated) {
        setDefaultAddress(updated);
        return true;
      }
    } catch (err) {
      console.warn('setAddressAsDefault error:', err);
    }
    return false;
  };

  const setDefaultDeliveryAddress = (address: CustomerAddress) => {
    setDefaultAddress(address);
    setSavedAddresses((prev) =>
      prev.map((a) => ({
        ...a,
        isDefault: a.id === address.id,
      }))
    );
  };

  const openOtpModal = (
    phone: string,
    mode: 'signin' | 'create_account' | 'verify_review' | 'direct_otp' | 'signin_otp',
    onSuccess?: (cust: Customer | null, addr: CustomerAddress | null) => void,
    extraData?: { fullName?: string; email?: string }
  ) => {
    setOtpModalPhone(phone);
    setOtpModalMode(mode);
    setOtpModalExtraData(extraData);
    setOtpModalCallback(() => onSuccess);
    setIsOtpModalOpen(true);
  };

  const closeOtpModal = () => {
    setIsOtpModalOpen(false);
    setOtpModalExtraData(undefined);
    setOtpModalCallback(undefined);
  };

  const sendOtp = async (phone: string) => {
    const normPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!normPhone || normPhone.length !== 10) {
      return { success: false, exists: false, error: 'Please enter a valid 10-digit mobile number' };
    }

    try {
      // Check Supabase first if available
      let existsInSupabase = false;
      let supaCustId: string | null = null;
      if (isSupabaseConfigured()) {
        try {
          const { customer } = await fetchSupabaseCustomerByPhone(normPhone);
          if (customer) {
            existsInSupabase = true;
            supaCustId = customer.id;
          }
        } catch (e) {
          console.warn('Supabase lookup during sendOtp error:', e);
        }
      }

      let serverResponseOk = false;
      let serverData: any = null;

      try {
        const res = await fetch('/api/auth/send-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: normPhone }),
        });

        if (res.status === 429) {
          const errData = await res.json().catch(() => ({}));
          const retrySec = Number(errData.retryAfter) || 600;
          return {
            success: false,
            exists: existsInSupabase,
            code: 'RATE_LIMIT_EXCEEDED',
            retryAfter: retrySec,
            error: errData.error || `Too many verification requests. Please wait ${Math.ceil(retrySec / 60)} minutes before trying again.`,
          };
        }

        if (res.ok) {
          serverData = await res.json();
          if (serverData.success) {
            serverResponseOk = true;
          }
        } else {
          // If server responded with a client error like 400 invalid phone, don't fallback
          const errData = await res.json().catch(() => ({}));
          if (errData?.error) {
            return {
              success: false,
              exists: existsInSupabase,
              error: errData.error,
            };
          }
        }
      } catch (networkErr) {
        console.warn('Server /api/auth/send-otp unreachable, falling back to direct Supabase OTP creation:', networkErr);
      }

      // If server API wasn't reachable (e.g. offline / direct static client),
      // generate OTP and save hash directly in Supabase customer_otps table
      if (!serverResponseOk) {
        const supaResult = await generateAndSaveSupabaseOtp(normPhone, supaCustId);
        if (supaResult.success) {
          return {
            success: true,
            exists: existsInSupabase,
            message: `Verification OTP generated for +91 ${normPhone}.`,
          };
        }
      }

      if (serverData && serverData.success) {
        return {
          success: true,
          exists: existsInSupabase || !!serverData.exists,
          message: serverData.message,
        };
      }

      return {
        success: false,
        exists: existsInSupabase,
        error: serverData?.error || 'Failed to send OTP. Please try again.',
      };
    } catch (err: any) {
      console.error('sendOtp error:', err);
      return { success: false, exists: false, error: err.message || 'Network error sending OTP' };
    }
  };

  const verifyOtp = async (
    phone: string,
    otp: string,
    extraData?: { fullName?: string; email?: string }
  ) => {
    const normPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    const cleanOtp = String(otp || '').trim();

    if (!normPhone || normPhone.length !== 10) {
      return { success: false, error: 'Invalid 10-digit mobile number' };
    }
    if (!cleanOtp || cleanOtp.length !== 6) {
      return { success: false, error: 'Please enter the 6-digit OTP' };
    }

    try {
      let verifiedCustomer: Customer | null = null;
      let defaultAddr: CustomerAddress | null = null;
      let welcomeEligible = true;
      let isNew = false;
      let verifiedSuccess = false;

      // 1. Try server-level verification
      try {
        const res = await fetch('/api/auth/verify-otp', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: normPhone, otp: cleanOtp, ...extraData }),
        });

        if (res.status === 429) {
          const errData = await res.json().catch(() => ({}));
          const retrySec = Number(errData.retryAfter) || 600;
          return {
            success: false,
            code: 'RATE_LIMIT_EXCEEDED',
            retryAfter: retrySec,
            error: errData.error || `Too many verification attempts. Please wait ${Math.ceil(retrySec / 60)} minutes before trying again.`,
          };
        }

        if (res.ok) {
          const data = await res.json();
          if (data.success) {
            if (data.token) {
              setStoredCustomerToken(data.token);
            }
            verifiedSuccess = true;
            verifiedCustomer = data.customer;
            defaultAddr = data.defaultAddress || null;
            welcomeEligible = data.welcomeDiscountEligible !== false;
            isNew = !!data.isNewCustomer;
          } else {
            return {
              success: false,
              error: data.error || 'Invalid OTP. Please check the code and try again.',
            };
          }
        } else {
          const errData = await res.json().catch(() => ({}));
          return {
            success: false,
            error: errData.error || 'Invalid OTP. Please check the code and try again.',
          };
        }
      } catch (serverErr) {
        console.warn('Server /api/auth/verify-otp call failed, falling back to direct Supabase OTP verification:', serverErr);
      }

      // 2. Direct Supabase verification fallback (for static hosting environments)
      if (!verifiedSuccess) {
        const supaVerifyResult = await verifySupabaseOtp(normPhone, cleanOtp);
        if (!supaVerifyResult.success) {
          return {
            success: false,
            error: supaVerifyResult.error || 'Invalid OTP code. Please try again.',
          };
        }
        verifiedSuccess = true;

        // Fetch existing customer details from Supabase if not returned by server
        if (!verifiedCustomer && isSupabaseConfigured()) {
          try {
            const { customer: existingCust, defaultAddress: existingAddr } = await fetchSupabaseCustomerByPhone(normPhone);
            if (existingCust) {
              verifiedCustomer = existingCust;
              if (existingAddr && !defaultAddr) {
                defaultAddr = existingAddr;
              }
              welcomeEligible = !existingCust.welcomeDiscountUsed;
              isNew = false;
            }
          } catch (fetchErr) {
            console.warn('Supabase fetchCustomerByPhone fallback warning:', fetchErr);
          }
        }
      }

      // 3. Ensure customer record exists in Supabase public.customers table
      if (isSupabaseConfigured()) {
        try {
          const resolvedName = extraData?.fullName?.trim() || verifiedCustomer?.fullName;
          const supaCust = await upsertSupabaseCustomer({
            phone: normPhone,
            fullName: resolvedName && resolvedName.toLowerCase() !== 'customer' ? resolvedName : (verifiedCustomer?.fullName || undefined),
            email: extraData?.email?.trim() || verifiedCustomer?.email,
          });
          if (supaCust) {
            verifiedCustomer = { ...(verifiedCustomer || {}), ...supaCust };
          }
        } catch (supaErr) {
          console.warn('Supabase customer upsert warning:', supaErr);
        }
      }

      // Fallback customer object if none was returned yet
      if (!verifiedCustomer) {
        verifiedCustomer = {
          id: 'cust-' + normPhone,
          phone: normPhone,
          fullName: extraData?.fullName || 'Customer',
          email: extraData?.email,
          createdAt: new Date().toISOString(),
        };
      }

      // Load or refresh customer's default address
      if (!defaultAddr && verifiedCustomer.id) {
        try {
          const addrs = await fetchCustomerAddresses(verifiedCustomer.id, normPhone);
          defaultAddr = addrs.find((a) => a.isDefault) || addrs[0] || null;
        } catch {}
      }

      setCustomer(verifiedCustomer);
      if (defaultAddr) {
        setDefaultAddress(defaultAddr);
      }
      setIsWelcomeDiscountEligible(welcomeEligible);

      if (otpModalCallback) {
        otpModalCallback(verifiedCustomer, defaultAddr);
      }

      return {
        success: true,
        customer: verifiedCustomer,
        defaultAddress: defaultAddr,
        welcomeDiscountEligible: welcomeEligible,
        isNewCustomer: isNew,
      };
    } catch (err: any) {
      console.error('verifyOtp error:', err);
      return { success: false, error: err.message || 'Network error verifying OTP' };
    }
  };

  const lookupCustomer = async (phone: string) => {
    const normPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!normPhone || normPhone.length !== 10) {
      return { exists: false, customer: null, defaultAddress: null };
    }

    try {
      // Try direct Supabase lookup first
      if (isSupabaseConfigured()) {
        try {
          const { customer, defaultAddress } = await fetchSupabaseCustomerByPhone(normPhone);
          if (customer) {
            return {
              exists: true,
              customer,
              defaultAddress,
              welcomeDiscountEligible: !customer.welcomeDiscountUsed,
            };
          }
        } catch (supaErr) {
          console.warn('Supabase customer lookup exception:', supaErr);
        }
      }

      const res = await fetch(`/api/customers/lookup?phone=${encodeURIComponent(normPhone)}`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        return { exists: false, customer: null, defaultAddress: null };
      }
      return {
        exists: !!data.exists,
        customer: data.customer || null,
        defaultAddress: data.defaultAddress || null,
        welcomeDiscountEligible: data.welcomeDiscountEligible !== false,
      };
    } catch (err) {
      console.error('lookupCustomer error:', err);
      return { exists: false, customer: null, defaultAddress: null };
    }
  };

  const saveProfile = async (data: {
    phone: string;
    fullName?: string;
    email?: string;
    marketingConsent?: boolean;
    address?: Partial<CustomerAddress>;
  }) => {
    const normPhone = String(data.phone || '').replace(/\D/g, '').slice(-10);

    let directSupaCust: Customer | null = null;
    let directSupaAddr: CustomerAddress | null = null;

    // If Supabase is active, persist directly
    if (isSupabaseConfigured() && normPhone) {
      try {
        const supaCust = await upsertSupabaseCustomer({
          phone: normPhone,
          fullName: data.fullName,
          email: data.email,
          marketingConsent: data.marketingConsent,
        });
        directSupaCust = supaCust;

        if (data.address && data.address.fullAddress && supaCust.id) {
          directSupaAddr = await upsertSupabaseCustomerAddress(supaCust.id, data.address);
        }

        setCustomer(supaCust);
        if (directSupaAddr) {
          setDefaultAddress(directSupaAddr);
          setSavedAddresses((prev) => deduplicateAddresses([directSupaAddr!, ...prev.filter((a) => a.id !== directSupaAddr!.id)]));
        }
      } catch (err) {
        console.warn('Direct Supabase profile save failed:', err);
      }
    }

    try {
      const res = await fetch('/api/customers/profile', {
        method: 'POST',
        credentials: 'same-origin',
        headers: getCustomerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(data),
      });
      const resData = await res.json();

      if (!res.ok || !resData.success) {
        return {
          success: false,
          customer: directSupaCust || undefined,
          address: directSupaAddr || null,
          error: resData.error || 'Failed to save customer profile',
        };
      }

      if (resData.customer) {
        setCustomer(resData.customer);
      }
      if (resData.defaultAddress) {
        setDefaultAddress(resData.defaultAddress);
        setSavedAddresses((prev) => deduplicateAddresses([resData.defaultAddress, ...prev.filter((a) => a.id !== resData.defaultAddress.id)]));
      }

      return {
        success: true,
        customer: resData.customer || directSupaCust || undefined,
        address: resData.defaultAddress || directSupaAddr || null,
      };
    } catch (err: any) {
      return {
        success: !!directSupaCust,
        customer: directSupaCust || undefined,
        address: directSupaAddr || null,
        error: err.message || 'Network error saving profile',
      };
    }
  };

  const logoutCustomer = () => {
    setCustomer(null);
    setDefaultAddress(null);
    setSavedAddresses([]);
    setIsWelcomeDiscountEligible(true);
    setStoredCustomerToken(null);
    try {
      localStorage.removeItem(STORAGE_KEY_CUSTOMER);
      localStorage.removeItem('swadclick_cust_address_v1');
      localStorage.removeItem('swadclick_cust_all_addresses_v1');
      localStorage.removeItem('swadclick_address_cache');
      localStorage.removeItem('gaonkaswad_customer_v1');
    } catch {}

    // Clear server-side HttpOnly cookie session
    fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch((err) => {
      console.warn('Server session logout warning:', err);
    });
  };

  const checkReviewEligibility = async (productId: string | number, phoneOrId?: string) => {
    try {
      const idToCheck = phoneOrId || customer?.id || customer?.phone;
      if (!idToCheck) {
        return { eligible: false, message: 'Please provide customer mobile number to verify purchase.' };
      }

      const queryParams = new URLSearchParams({ productId: String(productId) });
      if (!customer && idToCheck) {
        queryParams.append('phone', idToCheck);
      }

      const res = await fetch(`/api/reviews/eligibility?${queryParams.toString()}`, {
        credentials: 'same-origin',
        headers: getCustomerAuthHeaders(),
      });
      const data = await res.json();
      return {
        eligible: !!data.eligible,
        orderId: data.orderId,
        message: data.message,
      };
    } catch (err: any) {
      return { eligible: false, message: 'Error verifying purchase eligibility' };
    }
  };

  const submitVerifiedReview = async (data: {
    productId: string | number;
    userName: string;
    userLocation?: string;
    rating: number;
    comment: string;
    phone?: string;
    customerId?: string;
    orderId?: string;
  }) => {
    try {
      const res = await fetch('/api/reviews', {
        method: 'POST',
        credentials: 'same-origin',
        headers: getCustomerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          ...data,
          customerId: data.customerId || customer?.id,
          phone: data.phone || customer?.phone,
        }),
      });
      const resData = await res.json();

      if (!res.ok || !resData.success) {
        return { success: false, error: resData.error || 'Failed to submit review' };
      }

      return {
        success: true,
        message: resData.message,
        product: resData.product,
        review: resData.review,
      };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error submitting review' };
    }
  };

  return (
    <CustomerContext.Provider
      value={{
        customer,
        defaultAddress,
        savedAddresses,
        isCustomerLoggedIn: !!customer,
        isWelcomeDiscountEligible,
        isOtpModalOpen,
        otpModalPhone,
        otpModalMode,
        otpModalExtraData,
        otpModalOnSuccess: otpModalCallback,
        openOtpModal,
        closeOtpModal,
        sendOtp,
        verifyOtp,
        lookupCustomer,
        refreshCustomerProfile,
        fetchCustomerAddresses,
        saveNewAddress,
        updateAddress,
        deleteAddress,
        setAddressAsDefault,
        setDefaultDeliveryAddress,
        saveProfile,
        logoutCustomer,
        checkReviewEligibility,
        submitVerifiedReview,
      }}
    >
      {children}
    </CustomerContext.Provider>
  );
};

export const useCustomer = () => {
  const context = useContext(CustomerContext);
  if (!context) {
    throw new Error('useCustomer must be used within a CustomerProvider');
  }
  return context;
};
