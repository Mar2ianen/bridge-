export const isNumericId = (value: string): boolean => /^-?\d+$/.test(value.trim());

export const isPositiveSnowflake = (value: string): boolean => /^\d{8,30}$/.test(value.trim());

export const isSafeMaxId = (value: string): boolean => /^[A-Za-z0-9_-]{3,128}$/.test(value.trim());

export const isReasonableUserId = (value: string): boolean => /^\d{4,20}$/.test(value.trim());
