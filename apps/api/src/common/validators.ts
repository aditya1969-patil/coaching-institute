import { Transform } from 'class-transformer';
import {
  registerDecorator,
  ValidationOptions,
} from 'class-validator';

/** Trim string fields before validation so "   " cannot pass MinLength (FORM-02/19). */
export const Trim = () =>
  Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

/** Collapse internal whitespace runs too (names). */
export const TrimCollapse = () =>
  Transform(({ value }) =>
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value,
  );

/** Phone: optional +, digits/spaces/dashes, 7-15 digits total (FORM-06/10/19). */
export const PHONE_REGEX = /^\+?[0-9][0-9\s-]{5,18}[0-9]$/;
export function isValidPhone(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const digits = v.replace(/\D/g, '');
  return PHONE_REGEX.test(v.trim()) && digits.length >= 7 && digits.length <= 15;
}

export function IsPhone(options?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isPhone',
      target: object.constructor,
      propertyName,
      options: { message: 'phone must be a valid phone number (7-15 digits)', ...options },
      validator: { validate: (value: unknown) => isValidPhone(value) },
    });
  };
}

/** Our own authenticated upload path (stored in logoUrl/avatarUrl/fileUrl). */
export const UPLOAD_PATH_REGEX = /^\/api\/v1\/uploads\/[A-Za-z0-9._-]+$/;
export function isUploadPath(v: unknown): boolean {
  return typeof v === 'string' && UPLOAD_PATH_REGEX.test(v);
}

/** Only http/https URLs — blocks javascript:, data:, etc. (AUTH-28/FORM-19). */
export function isHttpUrl(v: unknown): boolean {
  if (typeof v !== 'string' || v.length > 2048) return false;
  try {
    const url = new URL(v);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function IsHttpUrl(options?: ValidationOptions) {
  return (object: object, propertyName: string) => {
    registerDecorator({
      name: 'isHttpUrl',
      target: object.constructor,
      propertyName,
      options: { message: 'must be a valid http(s) URL', ...options },
      validator: { validate: (value: unknown) => isHttpUrl(value) || isUploadPath(value) },
    });
  };
}

/** Person/institute names: no angle brackets (stored-XSS payloads rejected at the door). */
export const NAME_REGEX = /^[^<>]*$/;
