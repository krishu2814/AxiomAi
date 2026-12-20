import * as cheerio from "cheerio";
import crypto from "crypto";
import net from "net";
import { CacheService } from "./cacheService";
import { logger } from "../utils/logger";

// Checks whether an IPv4 or IPv6 literal belongs to loopback, private, or link-local ranges
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, "");

  // Handle IPv4-mapped IPv6 literals such as ::ffff:127.0.0.1
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice(7);
    if (net.isIPv4(mapped)) {
      return isPrivateOrReservedIp(mapped);
    }
  }

  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
    if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
      return true;
    }
    return false;
  }

  return false;
}

// Validates that an external scrape URL uses HTTP(S), lacks credentials, and avoids internal hosts
export function assertSafeExternalUrl(rawUrl: string): URL {
  if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
    throw new Error(`Invalid URL scheme: "${rawUrl}". Must begin with http:// or https://`);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL format: "${rawUrl}"`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("Blocked URL containing embedded credentials");
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error(`Blocked internal hostname for SSRF protection: "${host}"`);
  }

  if (net.isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
    throw new Error(`Blocked private or reserved IP for SSRF protection: "${host}"`);
  }

  return parsed;
}

// Clean structured content extracted from an external web page
export interface ScrapedContent {
  url: string;
  title: string;
  text: string;
  excerpt: string;
  links: string[];
  scrapedAt: string;
}

// Configuration options controlling HTTP timeouts and content thresholds
export interface ScraperOptions {
  timeoutMs?: number;
  maxContentLength?: number;
}

// Service responsible for downloading, parsing, and sanitizing web pages
export class ScraperService {
  // Scrapes and sanitizes web content from a given URL with automatic caching
  public static async scrapeUrl(url: string, options: ScraperOptions = {}): Promise<ScrapedContent> {
    const timeoutMs = options.timeoutMs ?? 10000;
    const maxContentLength = options.maxContentLength ?? 50000;

    // Validate URL scheme and block internal/loopback targets against SSRF
    assertSafeExternalUrl(url);

    // Check Redis or in-memory cache to prevent redundant HTTP network fetches
    const cacheKey = `scrape:${crypto.createHash("sha256").update(url).digest("hex")}`;
    const cached = await CacheService.get<ScrapedContent>(cacheKey);
    if (cached) {
      return cached;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      // Follow up to 3 redirects manually while re-validating each target URL
      let currentUrl = url;
      let response: Response | null = null;
      const maxRedirects = 3;

      for (let hop = 0; hop <= maxRedirects; hop++) {
        assertSafeExternalUrl(currentUrl);
        response = await fetch(currentUrl, {
          signal: controller.signal,
          redirect: "manual",
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; AxiomAi-ResearchBot/1.0; +https://github.com/krishu2814/AxiomAi)",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
          }
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (!location) {
            throw new Error(`Redirect HTTP ${response.status} missing Location header`);
          }
          if (hop === maxRedirects) {
            throw new Error("Exceeded maximum redirect hops");
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        break;
      }

      if (!response || !response.ok) {
        const status = response?.status ?? 0;
        const statusText = response?.statusText ?? "No response";
        throw new Error(`HTTP error ${status}: ${statusText}`);
      }

      const html = await response.text();
      const parsed = this.extractHtml(html, currentUrl, maxContentLength);

      // Cache extracted page content for 24 hours
      await CacheService.set(cacheKey, parsed, 86400);

      return parsed;
    } catch (err: any) {
      logger.error({ msg: "Web scraping failed for URL", url, error: err.message });
      throw new Error(`Failed to scrape URL ${url}: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // Parses raw HTML string and extracts cleaned title, body text, and links
  public static extractHtml(html: string, sourceUrl = "", maxContentLength = 50000): ScrapedContent {
    const $ = cheerio.load(html);

    // Remove boilerplate elements that introduce noise into research context
    $("script, style, noscript, svg, nav, footer, header, aside, iframe, form, button").remove();

    // Extract title prioritizing OpenGraph tags, title element, or top headline
    const ogTitle = $('meta[property="og:title"]').attr("content");
    const docTitle = $("title").text();
    const h1Title = $("h1").first().text();
    const title = (ogTitle || docTitle || h1Title || "Untitled Page").trim();

    // Select primary content container or fall back to document body
    const mainContainer = $("article, main, [role='main']").first();
    const targetElement = mainContainer.length > 0 ? mainContainer : $("body");

    // Extract text and normalize multiple spaces and linebreaks into clean prose
    const rawText = targetElement.text() || $("body").text() || "";
    const cleanText = rawText
      .replace(/\r\n/g, "\n")
      .replace(/\t/g, " ")
      .replace(/[ ]{2,}/g, " ")
      .replace(/\n\s*\n+/g, "\n\n")
      .trim();

    // Cap output text length to avoid token explosion
    const truncatedText = cleanText.slice(0, maxContentLength);

    // Create a 200-character summary excerpt appending ellipsis if original text exceeds 200 chars
    const excerpt = cleanText.slice(0, 200).replace(/\n/g, " ").trim() + (cleanText.length > 200 ? "..." : "");

    // Extract unique absolute hyperlinks from the page
    const linksSet = new Set<string>();
    $("a[href]").each((_i, elem) => {
      const href = $(elem).attr("href");
      if (href) {
        try {
          const absoluteUrl = sourceUrl ? new URL(href, sourceUrl).toString() : href;
          if (absoluteUrl.startsWith("http://") || absoluteUrl.startsWith("https://")) {
            linksSet.add(absoluteUrl);
          }
        } catch {
          // Ignore invalid URL strings
        }
      }
    });

    return {
      url: sourceUrl,
      title,
      text: truncatedText,
      excerpt,
      links: Array.from(linksSet).slice(0, 50),
      scrapedAt: new Date().toISOString()
    };
  }
}
