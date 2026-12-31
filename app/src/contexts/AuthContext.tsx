import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { useDispatch } from 'react-redux';
import type { AppDispatch } from '../store';
import { setUser as setReduxUser, logout as logoutUser, setLoading } from '../store/userSlice';
import { authAPI, supabase, LoginRequest, LoginResponse } from '../services/supabase';

// Update app/src/contexts/AuthContext.tsx
interface User {
  id: string;
  email: string;      // Now stored in profiles
  name: string;       // Renamed from full_name
  role: 'agent' | 'supervisor' | 'admin';  // Updated enum
  phone_number?: string;     // Renamed from phone_number (to match Redux type)
  avatar?: string;    // New field
  bio?: string;       // New field
  department?: string; // New field
  status?: string;    // New field
  preferences?: object; // New field
}

interface SignUpRequest {
  email: string;
  password: string;
  fullName: string;
  phone?: string;
}

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  accessToken: string | null;
  signIn: (credentials: LoginRequest) => Promise<void>;
  signUp: (userData: SignUpRequest) => Promise<{ error?: { message: string } }>;
  signOut: () => Promise<void>;
  forgotPassword: (email: string) => Promise<void>;
  resetPassword: (accessToken: string, refreshToken: string, newPassword: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

interface AuthProviderProps {
  children: ReactNode;
}

// Clear stale session and role copies from older builds
// shortcut: Remove this cleanup once all users have loaded the new build
const LEGACY_STORAGE_KEYS = ['navis-auth-tokens', 'navis-user'];

export function AuthProvider({ children }: AuthProviderProps) {
  const dispatch = useDispatch<AppDispatch>();
  const [user, setUserState] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isLoading, setIsLoadingState] = useState(true);

  // Sync user state with Redux
  const setUser = (userData: User | null) => {
    console.log('🔐 AuthContext: Setting user state:', userData);
    setUserState(userData);
    if (userData) {
      // Convert user data to match Redux User interface
      const reduxUser = {
        id: userData.id,
        name: userData.name,
        phone_number: userData.phone_number || '',
        email: userData.email,
        role: userData.role === 'supervisor' ? 'admin' : userData.role as 'agent' | 'admin', // Map supervisor to admin for Redux
        avatar: userData.avatar,
      };
      console.log('🔐 AuthContext: Dispatching Redux user:', reduxUser);
      dispatch(setReduxUser(reduxUser));
    } else {
      console.log('🔐 AuthContext: Logging out user from Redux');
      dispatch(logoutUser());
    }
  };

  const setIsLoading = (loading: boolean) => {
    setIsLoadingState(loading);
    dispatch(setLoading(loading));
  };

  // Restore roles from the database instead of stale browser copies
  useEffect(() => {
    LEGACY_STORAGE_KEYS.forEach(key => localStorage.removeItem(key));

    const restore = async () => {
      try {
        const restored = await authAPI.restoreSession();
        if (restored) {
          setUser(restored.user);
          setAccessToken(restored.accessToken);
        }
      } catch (error) {
        console.error('Could not restore the session:', error);
      } finally {
        setIsLoading(false);
      }
    };
    restore();

    // Update state only: supabase-js holds its session lock during this callback
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      setAccessToken(session?.access_token ?? null);
      if (event === 'SIGNED_OUT') {
        // Log the reason here: a failed refresh also triggers sign-out
        console.warn('Signed out (manual sign-out, or the session could not be refreshed)');
        setUser(null);
      }
    });
    return () => subscription.unsubscribe();
  }, []);

  const signIn = async (credentials: LoginRequest) => {
    try {
      setIsLoading(true);
      
      const authResponse = await authAPI.login(credentials);
      
      if (authResponse.success) {
        setUser(authResponse.user);
      } else {
        throw new Error('Authentication failed');
      }
    } catch (error) {
      console.error('Sign in error:', error);
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const signUp = async (userData: SignUpRequest) => {
    try {
      setIsLoading(true);
      
      // Use the new dedicated signup method
      const authResponse = await authAPI.signUp({
        email: userData.email,
        password: userData.password,
        fullName: userData.fullName,
        phone: userData.phone
      });

      if (authResponse.success) {
        setUser(authResponse.user);
        
        return {}; // Success
      } else {
        return { error: { message: 'Account creation failed' } };
      }
    } catch (error: any) {
      console.error('Sign up error:', error);
      return { error: { message: error.message || 'Account creation failed' } };
    } finally {
      setIsLoading(false);
    }
  };

  const signOut = async () => {
    try {
      setIsLoading(true);
      
      // Clear local state even if Supabase sign-out fails: the UI must no longer show a signed-in user
      try {
        await authAPI.logout(accessToken ?? '');
      } catch (logoutError) {
        console.error('Logout API call failed:', logoutError);
      }

      setUser(null);
      setAccessToken(null);
    } catch (error) {
      console.error('Sign out error:', error);
      setUser(null);
      setAccessToken(null);
    } finally {
      setIsLoading(false);
    }
  };

  const forgotPassword = async (email: string) => {
    try {
      await authAPI.forgotPassword(email);
    } catch (error) {
      console.error('Forgot password error:', error);
      throw error;
    }
  };

  const resetPassword = async (accessToken: string, refreshToken: string, newPassword: string) => {
    try {
      await authAPI.resetPassword(accessToken, refreshToken, newPassword);
    } catch (error) {
      console.error('Reset password error:', error);
      throw error;
    }
  };

  const value: AuthContextType = {
    user,
    isAuthenticated: !!user,
    isLoading,
    accessToken,
    signIn,
    signUp,
    signOut,
    forgotPassword,
    resetPassword,
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
