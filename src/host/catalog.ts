import { homedir } from 'node:os'
import { priceSourceOf, pricesBookOf, type ModelBook } from '../shared/pricing'
import { asRecord } from './record'
import { NODE_FILE_IO, storagePathOf, type FileIo } from './storage'

export const CATALOG_TTL_MS = 60 * 60 * 1000

const PRICES_FAILURE_BACKOFF_MS = 30_000

const CACHE_READ_ATTEMPTS = 2

const PRICES_URL = 'https://models.dev/api.json'

const FETCH_TIMEOUT_MS = 8_000

export const PRICE_BOOK_FORMAT = 1

export const PRICE_BOOK_FILE = `price-book.v${PRICE_BOOK_FORMAT}.json`

export type PriceCacheIo = FileIo

export function priceBookPath(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  return storagePathOf(PRICE_BOOK_FILE, env, home)
}

export type CatalogFetcher = (url: string, init: RequestInit) => Promise<Response>

export interface CatalogOptions {
  fetch?: CatalogFetcher
  now?: () => number
  ttlMs?: number
  cachePath?: string | null
  cacheIo?: PriceCacheIo
}

export interface CatalogEntry {
  ready: boolean
  failed: boolean
  checkedAt: number
}

export interface CatalogService {
  ensure(): void
  book(): ModelBook | null
  pricesVersion(): number
  prices(): Promise<CatalogEntry>
  dispose(): void
}

export function createCatalogService(options: CatalogOptions = {}): CatalogService {
  const fetcher: CatalogFetcher = options.fetch ?? ((url, init) => fetch(url, init))
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? CATALOG_TTL_MS
  const cachePath = options.cachePath === undefined ? priceBookPath() : options.cachePath
  const cacheIo = options.cacheIo ?? NODE_FILE_IO
  const prices = { at: 0, inflight: null as Promise<void> | null }
  const books = { book: null as ModelBook | null, failed: false, version: 0 }
  let disposed = false
  let cacheSettled = false
  let cacheReads = 0

  const fresh = (at: number): boolean => at !== 0 && now() - at < ttlMs

  const readJson = async (url: string): Promise<unknown> => {
    const response = await fetcher(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`catalog fetch ${response.status}`)
    return response.json()
  }

  const loadCachedBook = async (): Promise<void> => {
    if (cacheSettled) return
    if (cachePath === null) {
      cacheSettled = true
      return
    }
    let text: string
    try {
      cacheReads++
      text = await cacheIo.read(cachePath)
    } catch {
      if (cacheReads >= CACHE_READ_ATTEMPTS) cacheSettled = true
      return
    }
    cacheSettled = true
    try {
      const data = asRecord(JSON.parse(text))
      if (data === null || data.format !== PRICE_BOOK_FORMAT) return
      const fetchedAt = data.fetchedAt
      if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) || fetchedAt < 0 || fetchedAt > now() + ttlMs) return
      const book = pricesBookOf(data.source)
      if (book === null || Object.keys(book.prices).length === 0) return
      books.book = book
      books.failed = false
      prices.at = fetchedAt
      books.version++
    } catch {
    }
  }

  const saveBook = async (source: Record<string, unknown>, fetchedAt: number): Promise<void> => {
    if (cachePath === null || Object.keys(source).length === 0) return
    try {
      await cacheIo.write(cachePath, JSON.stringify({ format: PRICE_BOOK_FORMAT, fetchedAt, source }))
    } catch {
    }
  }

  const ensurePrices = (): void => {
    if (disposed || prices.inflight !== null || books.book !== null && fresh(prices.at)) return
    if (books.book === null && books.failed && prices.at !== 0 && now() - prices.at < PRICES_FAILURE_BACKOFF_MS) return
    prices.inflight = (async () => {
      try {
        await loadCachedBook()
        if (books.book !== null && fresh(prices.at)) return
        const source = priceSourceOf(await readJson(PRICES_URL))
        const book = source === null ? null : pricesBookOf(source)
        if (source === null || book === null || Object.keys(book.prices).length === 0) {
          books.failed = true
          prices.at = now()
          return
        }
        books.book = book
        books.failed = false
        prices.at = now()
        books.version++
        void saveBook(source, prices.at)
      } catch {
        books.failed = true
        prices.at = now()
      } finally {
        prices.inflight = null
      }
    })()
  }

  return {
    ensure(): void {
      ensurePrices()
    },
    book(): ModelBook | null {
      return books.book
    },
    pricesVersion(): number {
      return books.version
    },
    async prices(): Promise<CatalogEntry> {
      ensurePrices()
      if (prices.inflight !== null) await prices.inflight
      return { ready: books.book !== null, failed: books.failed, checkedAt: prices.at }
    },
    dispose(): void {
      disposed = true
      books.book = null
    },
  }
}
