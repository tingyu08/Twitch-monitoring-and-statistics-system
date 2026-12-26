import { cacheManager } from "../../utils/cache-manager";
import type { CacheSetOptions } from "../../utils/cache-manager";

export async function getOrSetWithOptionalTags<T>(
  key: string,
  factory: () => Promise<T>,
  ttl: number,
  tags: string[],
  options: CacheSetOptions = {}
): Promise<T> {
  const tagged = (
    cacheManager as unknown as {
      getOrSetWithTags?: (
        cacheKey: string,
        cacheFactory: () => Promise<T>,
        cacheTtl?: number,
        cacheTags?: string[],
        cacheOptions?: CacheSetOptions
      ) => Promise<T>;
    }
  ).getOrSetWithTags;

  if (typeof tagged === "function") {
    return tagged.call(cacheManager, key, factory, ttl, tags, options);
  }

  return cacheManager.getOrSet(key, factory, ttl, options);
}
