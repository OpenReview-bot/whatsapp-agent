
/** Combinators and scalar contracts that the API response contracts are built from. */

export type ResponseContract<T> = (value: unknown) => value is T;

export type ContractOutput<T> = T extends ResponseContract<infer Value> ? Value : never;
export type Fields = Record<string, ResponseContract<unknown>>;
export type OptionalKeys<T extends Fields> = {
  [Key in keyof T]: undefined extends ContractOutput<T[Key]> ? Key : never;
}[keyof T];
export type ContractObject<T extends Fields> = {
  [Key in Exclude<keyof T, OptionalKeys<T>>]: ContractOutput<T[Key]>;
} & {
  [Key in OptionalKeys<T>]?: ContractOutput<T[Key]>;
};

export const record = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

export function fields<T extends Fields>(properties: T): ResponseContract<ContractObject<T>> {
  return (value): value is ContractObject<T> => record(value)
    && Object.entries(properties).every(([key, matches]) => matches(value[key]));
}

export function array<T>(matches: ResponseContract<T>): ResponseContract<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(matches);
}

export function optional<T>(matches: ResponseContract<T>): ResponseContract<T | undefined> {
  return (value): value is T | undefined => value === undefined || matches(value);
}

export function nullable<T>(matches: ResponseContract<T>): ResponseContract<T | null> {
  return (value): value is T | null => value === null || matches(value);
}

export function oneOf<const T extends readonly (string | number)[]>(...choices: T): ResponseContract<T[number]> {
  return (value): value is T[number] => choices.some((choice) => choice === value);
}

export const string: ResponseContract<string> = (value): value is string => typeof value === 'string';
export const trueLiteral: ResponseContract<true> = (value): value is true => value === true;
export const number: ResponseContract<number> = (value): value is number => typeof value === 'number' && Number.isFinite(value);
export const boolean: ResponseContract<boolean> = (value): value is boolean => typeof value === 'boolean';
export const unknownElement: ResponseContract<unknown> = (_value: unknown): _value is unknown => true;
export const stringRecord: ResponseContract<Record<string, string>> = (value): value is Record<string, string> =>
  record(value) && Object.values(value).every((entry) => typeof entry === 'string');
export const numberRecord: ResponseContract<Record<string, number>> = (value): value is Record<string, number> =>
  record(value) && Object.values(value).every((entry) => typeof entry === 'number' && Number.isFinite(entry));
export const strings = array(string);
export const optionalString = optional(string);
export const optionalNumber = optional(number);
