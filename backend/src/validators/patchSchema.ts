import { z } from 'zod';

// Zod 4 applies defaults even inside .partial(). A PATCH must leave omitted
// fields alone, including visibility, balances, and inventory quantities.
export function patchSchema<T extends z.ZodRawShape>(schema: z.ZodObject<T>) {
  const fields = Object.fromEntries(Object.entries(schema.shape).map(([key, field]) => [
    key, field instanceof z.ZodDefault ? field.unwrap() : field,
  ])) as { [K in keyof T]: T[K] extends z.ZodDefault<infer Inner> ? Inner : T[K] };
  return z.object(fields).partial();
}
