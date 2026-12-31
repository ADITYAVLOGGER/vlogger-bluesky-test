const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const DATABASE_URL = String(process.env.DATABASE_URL || "").trim();
if (!DATABASE_URL) {
    console.error("DATABASE_URL missing");
    process.exit(1);
}

const MAX_PER_COUNTRY = 300;
const COUNTRIES_PER_RUN = Math.max(
    1,
    Math.min(6, Number(process.env.WORKER_COUNTRIES_PER_RUN) || 3)
);
const BSKY_API = "https://bsky.app";
const MASTODON_HOSTS = ["mastodon.social", "mastodon.online", "mstdn.social"];
const MASTODON_TOKEN = String(process.env.MASTODON_ACCESS_TOKEN || "").trim();

const pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes("localhost")
        ? false
        : { rejectUnauthorized: false },
    max: 2
});

function cleanText(value) {
    return typeof value === "string" ? value.trim() : "";
}

function safeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function stripHtml(value = "") {
    return String(value || "")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<\/p>/gi, " ")
        .replace(/<[^>]*>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/\s+/g, " ")
        .trim();
}

function contentHash(text = "", creatorName = "") {
    const norm = `${cleanText(text)} ${cleanText(creatorName)}`
        .toLowerCase()
        .replace(/https?:\/\/\S+|www\.\S+/gi, " ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
    return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

function cleanHeadline(text = "", creatorName = "") {
    const stripped = cleanText(text)
        .replace(/https?:\/\/\S+|www\.\S+/gi, " ")
        .replace(/(?:\s+#[\p{L}\p{N}_-]+)+\s*$/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (stripped.length >= 6) return stripped.slice(0, 95);
    const creator = cleanText(creatorName);
    return creator ? `${creator} — Daily vlog` : "Daily vlog";
}

const CITY_BY_COUNTRY = new Map();

function loadCities() {
    const file = path.join(__dirname, "cities15000.txt");
    if (!fs.existsSync(file)) return;

    const raw = fs.readFileSync(file, "utf8");
    const grouped = new Map();

    for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const fields = line.split("\t");
        if (fields.length < 19) continue;
        if (cleanText(fields[6]) !== "P") continue;

        const code = cleanText(fields[8]).toUpperCase();
        const name = cleanText(fields[2] || fields[1]);
        const pop = Math.max(0, Number(fields[14]) || 0);
        if (!/^[A-Z]{2}$/.test(code) || !name) continue;

        if (!grouped.has(code)) grouped.set(code, []);
        grouped.get(code).push({ name, pop });
    }

    for (const [code, list] of grouped.entries()) {
        list.sort((a, b) => b.pop - a.pop);
        const seen = new Set();
        const unique = [];
        for (const city of list) {
            const k = city.name.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k);
            unique.push(city.name);
        }
        CITY_BY_COUNTRY.set(code, unique);
    }
}

loadCities();

function getCountryProfile(code) {
    let englishName = "";
    try {
        const en = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
        if (en && en.toUpperCase() !== code) englishName = en.trim();
    } catch {}

    const langs = [];
    try {
        const max = new Intl.Locale(`und-${code}`).maximize();
        if (max.language && max.language !== "und") {
            langs.push(max.language.toLowerCase());
        }
    } catch {}

    let nativeName = "";
    if (langs[0]) {
        try {
            const nat = new Intl.DisplayNames([langs[0]], { type: "region" }).of(code);
            if (nat && nat.toUpperCase() !== code) nativeName = nat.trim();
        } catch {}
    }

    return {
        code,
        englishName,
        nativeName,
        primaryLang: langs[0] || "",
        cities: CITY_BY_COUNTRY.get(code) || []
    };
}

function matchesHandleTld(handle = "", code = "") {
    const clean = cleanText(handle).toLowerCase().replace(/^@/, "").split("@").pop();
    if (!clean || !clean.includes(".")) return false;
    const lower = code.toLowerCase();
    const suffixes = lower === "gb" ? [".uk", ".gb"] : [`.${lower}`];
    return suffixes.some(s => clean.endsWith(s));
}

const BLOCKED_TEXT_RE =
    /\b(?:porn|porno|nsfw|nude|nudes|onlyfans|xxx|fetish|bdsm|amazon\.[a-z.]{2,6}|amzn\.to|flipkart\.com|myntra\.com|meesho\.com|shopify\.com|promo code|discount code|add to cart|novelty gift|breaking news|hindinews|police|arrested|smuggling|trade deal|tariff|parliament)\b/i;

const NEWS_OR_SHOP_AUTHOR_RE =
    /\b(?:news|khabar|times|voice|press|bulletin|updates|journal|tribune|gazette|media|samachar|deals|shop|store|coupon|boutique)\b/i;

const MULTI_COUNTRY_TAG_RE =
    /^(india|pakistan|china|france|russia|israel|iran|usa|unitedstates|unitedkingdom|uk|japan|germany|brazil|canada|ukraine|australia|newzealand)$/;

function scoreVlog(text = "", author = "") {
    if (!text || BLOCKED_TEXT_RE.test(text) || NEWS_OR_SHOP_AUTHOR_RE.test(author)) {
        return 0;
    }

    const tags = text.match(/#[\p{L}\p{N}_-]+/gu) || [];
    const distinct = new Set(
        tags.map(t => t.slice(1).toLowerCase()).filter(t => MULTI_COUNTRY_TAG_RE.test(t))
    );
    if (distinct.size >= 3) return 0;

    const lower = text.toLowerCase();
    let score = 10;
    if (/\b(?:vlog|daily vlog|mini vlog|travel vlog|food vlog|weekend vlog)\b/.test(lower)) {
        score += 45;
    }
    if (/\b(?:day in my life|morning routine|evening routine|daily routine|weekend|street food|cafe|road trip)\b/.test(lower)) {
        score += 25;
    }
    if (/\b(?:my |today i|today we|i went|we went|i visited|we visited)\b/.test(lower)) {
        score += 15;
    }
    const hasLink = /https?:\/\/|www\./i.test(text);
    const shortClean = text.trim().length > 0 && text.trim().length <= 90 && !hasLink;
    if (score >= 20 || (shortClean && score >= 10)) return Math.min(100, score);
    return 0;
}

function evaluateCountryLedger(profile, item) {
    const code = profile.code;
    const text = `${item.title} ${item.description}`.toLowerCase();
    const authorText = `${item.creatorName} ${item.creatorHandle} ${item.creatorBio || ""}`.toLowerCase();
    const lang = cleanText(item.language).toLowerCase().split("-")[0];

    let creatorScore = 0;
    if (matchesHandleTld(item.creatorHandle, code) || matchesHandleTld(item.instanceHost, code)) {
        creatorScore += 45;
    }
    if (profile.englishName && authorText.includes(profile.englishName.toLowerCase())) {
        creatorScore += 35;
    }
    if (profile.nativeName && authorText.includes(profile.nativeName.toLowerCase())) {
        creatorScore += 35;
    }
    const topCities = profile.cities.slice(0, 25).map(c => c.toLowerCase());
    if (topCities.some(c => c.length >= 3 && authorText.includes(c))) {
        creatorScore += 35;
    }

    let videoScore = 0;
    if (profile.englishName && text.includes(profile.englishName.toLowerCase())) {
        videoScore += 45;
    }
    if (profile.nativeName && text.includes(profile.nativeName.toLowerCase())) {
        videoScore += 45;
    }
    if (topCities.some(c => c.length >= 3 && text.includes(c))) {
        videoScore += 40;
    }
    if (lang && lang !== "en" && profile.primaryLang === lang) {
        videoScore += 35;
    }

    const creatorCountry = creatorScore >= 40 ? code : null;
    const videoCountry = videoScore >= 40 ? code : null;
    const combined = Math.min(100, Math.max(creatorScore, videoScore));

    return { creatorCountry, videoCountry, score: combined };
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 6000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { headers, signal: controller.signal });
        if (res.status === 429) {
            const err = new Error("RATE_LIMIT_429");
            err.transient = true;
            throw err;
        }
        if (!res.ok) return null;
        return await res.json();
    } catch (err) {
        if (err.name === "AbortError" || err.transient) {
            const e = new Error(err.message || "TIMEOUT");
            e.transient = true;
            throw e;
        }
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function discoverForCountry(stateRow) {
    const code = cleanText(stateRow.country).toUpperCase();
    const profile = getCountryProfile(code);
    const cityOffset = Math.max(0, Number(stateRow.city_offset) || 0);
    const batchCities = [];
    if (profile.cities.length > 0) {
        for (let i = 0; i < Math.min(4, profile.cities.length); i++) {
            batchCities.push(profile.cities[(cityOffset + i) % profile.cities.length]);
        }
    }
    const nextCityOffset =
        profile.cities.length > 0
            ? (cityOffset + batchCities.length) % profile.cities.length
            : 0;

    const queries = [
        profile.englishName ? `${profile.englishName} vlog` : "",
        profile.nativeName && profile.primaryLang !== "en" ? profile.nativeName : "",
        ...batchCities.slice(0, 3).map(c => `${c} vlog`)
    ].filter(Boolean);

    const found = [];
    let transientErrors = 0;

    for (const q of queries) {
        const params = new URLSearchParams({ q, sort: "latest", limit: "50" });
        if (
            profile.primaryLang &&
            profile.primaryLang !== "en" &&
            profile.nativeName &&
            q === profile.nativeName
        ) {
            params.set("lang", profile.primaryLang);
        }
        try {
            const data = await fetchJsonWithTimeout(
                `${BSKY_API}/xrpc/app.bsky.feed.searchPosts?${params.toString()}`,
                { Accept: "application/json", "User-Agent": "VloggerWorker/2.0" }
            );
            for (const post of Array.isArray(data?.posts) ? data.posts : []) {
                const playlist =
                    cleanText(post?.embed?.playlist) ||
                    cleanText(post?.embed?.video?.playlist);
                if (!playlist) continue;

                const caption = cleanText(post?.record?.text);
                const creatorName =
                    cleanText(post?.author?.displayName) ||
                    cleanText(post?.author?.handle) ||
                    "Creator";
                const creatorHandle = cleanText(post?.author?.handle);
                const vScore = scoreVlog(caption, `${creatorName} ${creatorHandle}`);
                if (vScore <= 0) continue;

                const langs = Array.isArray(post?.record?.langs) ? post.record.langs : [];
                const publishedAt =
                    Date.parse(cleanText(post?.indexedAt) || cleanText(post?.record?.createdAt)) ||
                    Date.now();
                const rkey = cleanText(post?.uri).split("/").pop();

                found.push({
                    uniqueId: cleanText(post?.uri),
                    provider: "bluesky",
                    videoUrl: playlist,
                    thumbnailUrl:
                        cleanText(post?.embed?.thumbnail) ||
                        cleanText(post?.embed?.video?.thumbnail) ||
                        null,
                    originalPostUrl:
                        creatorHandle && rkey
                            ? `https://bsky.app{encodeURIComponent(creatorHandle)}/post/${encodeURIComponent(rkey)}`
                            : null,
                    title: cleanHeadline(caption, creatorName),
                    description: caption.slice(0, 500),
                    creatorId: cleanText(post?.author?.did),
                    creatorName,
                    creatorHandle,
                    creatorAvatar: cleanText(post?.author?.avatar) || null,
                    creatorBio: cleanText(post?.author?.description),
                    language: langs[0] || null,
                    publishedAt,
                    vlogScore: vScore,
                    engagementScore:
                        safeNumber(post?.likeCount) +
                        safeNumber(post?.repostCount) * 2 +
                        safeNumber(post?.replyCount)
                });
            }
        } catch {
            transientErrors++;
        }
    }

    // Saved verified creators refresh (up to 4 creators per country run)
    const { rows: savedCreators } = await pgPool.query(
        `
        SELECT provider_id
        FROM country_creators
        WHERE country = $1 AND provider = 'bluesky' AND is_active = TRUE
        ORDER BY trust_score DESC, last_fetched_at ASC NULLS FIRST
        LIMIT 4
        `,
        [code]
    );
    for (const row of savedCreators) {
        try {
            const data = await fetchJsonWithTimeout(
                `${BSKY_API}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(row.provider_id)}&filter=posts_with_media&limit=10`,
                { Accept: "application/json", "User-Agent": "VloggerWorker/2.0" }
            );
            for (const entry of Array.isArray(data?.feed) ? data.feed : []) {
                const post = entry?.post;
                const playlist =
                    cleanText(post?.embed?.playlist) ||
                    cleanText(post?.embed?.video?.playlist);
                if (!playlist) continue;
                const caption = cleanText(post?.record?.text);
                const creatorName = cleanText(post?.author?.displayName) || "Creator";
                const creatorHandle = cleanText(post?.author?.handle);
                const vScore = scoreVlog(caption, `${creatorName} ${creatorHandle}`);
                if (vScore <= 0) continue;

                found.push({
                    uniqueId: cleanText(post?.uri),
                    provider: "bluesky",
                    videoUrl: playlist,
                    thumbnailUrl:
                        cleanText(post?.embed?.thumbnail) ||
                        cleanText(post?.embed?.video?.thumbnail) ||
                        null,
                    originalPostUrl: null,
                    title: cleanHeadline(caption, creatorName),
                    description: caption.slice(0, 500),
                    creatorId: row.provider_id,
                    creatorName,
                    creatorHandle,
                    creatorAvatar: cleanText(post?.author?.avatar) || null,
                    creatorBio: "",
                    language: null,
                    publishedAt: Date.parse(cleanText(post?.indexedAt)) || Date.now(),
                    vlogScore: vScore,
                    engagementScore: safeNumber(post?.likeCount)
                });
            }
            await pgPool.query(
                `UPDATE country_creators SET last_fetched_at = NOW() WHERE provider = 'bluesky' AND provider_id = $1 AND country = $2`,
                [row.provider_id, code]
            );
        } catch {
            transientErrors++;
        }
    }

    // Mastodon tag discovery
    const slug = v =>
        cleanText(v)
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]/g, "");
    const mastoTags = [
        ...new Set(
            [slug(profile.englishName), ...batchCities.slice(0, 2).map(slug)].filter(
                t => t.length >= 3
            )
        )
    ].slice(0, 3);

    for (const host of MASTODON_HOSTS) {
        for (const tag of mastoTags) {
            const headers = { Accept: "application/json", "User-Agent": "VloggerWorker/2.0" };
            if (host === "mastodon.social" && MASTODON_TOKEN) {
                headers.Authorization = `Bearer ${MASTODON_TOKEN}`;
            }
            try {
                const list = await fetchJsonWithTimeout(
                    `https://${host}/api/v1/timelines/tag/${encodeURIComponent(tag)}?only_media=true&limit=25`,
                    headers
                );
                if (!Array.isArray(list)) continue;
                for (const st of list) {
                    if (st?.sensitive === true || st?.account?.bot === true) continue;
                    const vid = (Array.isArray(st?.media_attachments) ? st.media_attachments : []).find(
                        m => cleanText(m?.type).toLowerCase() === "video" && (m?.url || m?.remote_url)
                    );
                    if (!vid) continue;
                    const desc = stripHtml(st?.content || "");
                    const creatorName =
                        cleanText(st?.account?.display_name) ||
                        cleanText(st?.account?.username) ||
                        "Creator";
                    const creatorHandle = cleanText(st?.account?.acct);
                    const vScore = scoreVlog(desc, `${creatorName} ${creatorHandle}`);
                    if (vScore <= 0) continue;

                    found.push({
                        uniqueId: `mastodon_${cleanText(st?.id)}`,
                        provider: "mastodon",
                        videoUrl: cleanText(vid?.url) || cleanText(vid?.remote_url),
                        thumbnailUrl: cleanText(vid?.preview_url) || null,
                        originalPostUrl: cleanText(st?.url) || null,
                        title: cleanHeadline(desc, creatorName),
                        description: desc.slice(0, 500),
                        creatorId: creatorHandle || cleanText(st?.account?.id),
                        instanceHost: host,
                        accountId: cleanText(st?.account?.id),
                        creatorName,
                        creatorHandle,
                        creatorAvatar: cleanText(st?.account?.avatar) || null,
                        creatorBio: stripHtml(st?.account?.note || ""),
                        language: cleanText(st?.language).split("-")[0] || null,
                        publishedAt: Date.parse(cleanText(st?.created_at)) || Date.now(),
                        vlogScore: vScore,
                        engagementScore:
                            safeNumber(st?.favourites_count) +
                            safeNumber(st?.reblogs_count) * 2
                    });
                }
            } catch {
                transientErrors++;
            }
        }
    }

    let inserted = 0;
    const client = await pgPool.connect();
    try {
        await client.query("BEGIN");

        for (const item of found) {
            const ledger = evaluateCountryLedger(profile, item);
            if (!ledger.creatorCountry && !ledger.videoCountry) continue;

            const hash = contentHash(item.description, item.creatorName);
            const dup = await client.query(
                `SELECT 1 FROM indexed_videos WHERE country = $1 AND (unique_id = $2 OR content_hash = $3) LIMIT 1`,
                [code, item.uniqueId, hash]
            );
            if (dup.rowCount > 0) continue;

            const rankRes = await client.query(
                `
                UPDATE country_discovery_state
                SET next_feed_rank = next_feed_rank + 1
                WHERE country = $1
                RETURNING next_feed_rank - 1 AS assigned_rank
                `,
                [code]
            );
            const assignedRank = rankRes.rows[0]?.assigned_rank || 1;

            const payload = {
                uniqueId: item.uniqueId,
                provider: item.provider,
                videoUrl: item.videoUrl,
                thumbnailUrl: item.thumbnailUrl,
                originalPostUrl: item.originalPostUrl,
                title: item.title,
                description: item.description,
                creatorId: item.creatorId,
                creatorName: item.creatorName,
                creatorHandle: item.creatorHandle,
                creatorAvatar: item.creatorAvatar,
                language: item.language,
                detectedCountry: code,
                creatorCountry: ledger.creatorCountry || "UNKNOWN",
                videoCountry: ledger.videoCountry || code,
                countryConfidence: ledger.score,
                vlogScore: item.vlogScore,
                engagementScore: item.engagementScore,
                publishedAt: item.publishedAt,
                feedRank: Number(assignedRank)
            };

            await client.query(
                `
                INSERT INTO indexed_videos (
                    country, unique_id, provider, published_at, payload, updated_at,
                    feed_rank, creator_id, creator_country, video_country,
                    content_hash, country_score, vlog_score, is_active, last_checked_at
                )
                VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,TRUE,NOW())
                ON CONFLICT (country, unique_id) DO NOTHING
                `,
                [
                    code,
                    item.uniqueId,
                    item.provider,
                    item.publishedAt,
                    JSON.stringify(payload),
                    Date.now(),
                    assignedRank,
                    item.creatorId,
                    ledger.creatorCountry,
                    ledger.videoCountry,
                    hash,
                    ledger.score,
                    item.vlogScore
                ]
            );

            if (item.creatorId && ledger.score >= 55) {
                await client.query(
                    `
                    INSERT INTO country_creators (
                        provider, provider_id, country, instance_host, account_id, country_score, trust_score
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, 55)
                    ON CONFLICT (provider, provider_id, country) DO UPDATE SET
                        trust_score = LEAST(100, country_creators.trust_score + 2),
                        country_score = GREATEST(country_creators.country_score, EXCLUDED.country_score)
                    `,
                    [
                        item.provider,
                        item.creatorId,
                        code,
                        item.instanceHost || null,
                        item.accountId || null,
                        ledger.score
                    ]
                );
            }

            inserted++;
        }

        // Enforce equal MAX_PER_COUNTRY = 300 cap (deactivate oldest ranks above 300)
        await client.query(
            `
            WITH keep AS (
                SELECT unique_id
                FROM indexed_videos
                WHERE country = $1 AND is_active = TRUE
                ORDER BY feed_rank DESC NULLS LAST
                LIMIT $2
            )
            UPDATE indexed_videos
            SET is_active = FALSE
            WHERE country = $1
              AND is_active = TRUE
              AND unique_id NOT IN (SELECT unique_id FROM keep)
            `,
            [code, MAX_PER_COUNTRY]
        );

        const countRes = await client.query(
            `SELECT COUNT(*)::int AS cnt FROM indexed_videos WHERE country = $1 AND is_active = TRUE`,
            [code]
        );
        const activeCount = countRes.rows[0]?.cnt || 0;

        // Error vs genuinely empty retry backoff
        if (inserted === 0 && transientErrors > 0) {
            await client.query(
                `
                UPDATE country_discovery_state
                SET city_offset = $2,
                    video_count = $3,
                    error_streak = error_streak + 1,
                    last_status = 'transient_error',
                    last_run_at = NOW(),
                    next_run_at = NOW() + INTERVAL '12 minutes',
                    locked_until = NULL
                WHERE country = $1
                `,
                [code, nextCityOffset, activeCount]
            );
        } else if (inserted === 0) {
            const nextEmpty = Number(stateRow.empty_streak || 0) + 1;
            const cooldownMinutes = nextEmpty >= 2 ? 360 : 30;
            await client.query(
                `
                UPDATE country_discovery_state
                SET city_offset = $2,
                    video_count = $3,
                    empty_streak = $4,
                    error_streak = 0,
                    needs_refill = FALSE,
                    last_status = 'empty',
                    last_run_at = NOW(),
                    next_run_at = NOW() + make_interval(mins => $5),
                    locked_until = NULL
                WHERE country = $1
                `,
                [code, nextCityOffset, activeCount, nextEmpty, cooldownMinutes]
            );
        } else {
            await client.query(
                `
                UPDATE country_discovery_state
                SET city_offset = $2,
                    video_count = $3,
                    empty_streak = 0,
                    error_streak = 0,
                    needs_refill = FALSE,
                    last_status = 'ok',
                    last_run_at = NOW(),
                    next_run_at = NOW() + INTERVAL '15 minutes',
                    locked_until = NULL
                WHERE country = $1
                `,
                [code, nextCityOffset, activeCount]
            );
        }

        await client.query("COMMIT");
        console.log(
            `HARVEST DONE | country=${code} | inserted=${inserted} | active=${activeCount} | transientErrors=${transientErrors}`
        );
    } catch (error) {
        await client.query("ROLLBACK");
        await pgPool.query(
            `UPDATE country_discovery_state SET locked_until = NULL, last_status = 'error' WHERE country = $1`,
            [code]
        );
        console.log(`HARVEST ERROR | country=${code} |`, error?.message || error);
    } finally {
        client.release();
    }
}

async function pruneBrokenSample() {
    const { rows } = await pgPool.query(
        `
        SELECT country, unique_id, payload->>'videoUrl' AS video_url
        FROM indexed_videos
        WHERE is_active = TRUE
        ORDER BY last_checked_at ASC NULLS FIRST
        LIMIT 12
        `
    );

    for (const row of rows) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        let dead = false;
        try {
            const res = await fetch(row.video_url, {
                method: "HEAD",
                headers: { "User-Agent": "VloggerWorker/2.0" },
                signal: controller.signal
            });
            dead = res.status === 404 || res.status === 410;
        } catch {
            dead = false;
        } finally {
            clearTimeout(timer);
        }

        await pgPool.query(
            `
            UPDATE indexed_videos
            SET is_active = CASE WHEN $3 THEN FALSE ELSE is_active END,
                last_checked_at = NOW()
            WHERE country = $1 AND unique_id = $2
            `,
            [row.country, row.unique_id, dead]
        );
    }
}

async function seedAllIsoCountries() {
    const codes = Array.from(CITY_BY_COUNTRY.keys()).filter(c => /^[A-Z]{2}$/.test(c));
    if (codes.length === 0) return;
    await pgPool.query(
        `
        INSERT INTO country_discovery_state (country)
        SELECT UNNEST($1::char(2)[])
        ON CONFLICT (country) DO NOTHING
        `,
        [codes]
    );
}

async function main() {
    await seedAllIsoCountries();

    const { rows: claimed } = await pgPool.query(
        `
        WITH picked AS (
            SELECT country
            FROM country_discovery_state
            WHERE (locked_until IS NULL OR locked_until < NOW())
              AND (needs_refill = TRUE OR next_run_at <= NOW())
            ORDER BY
                needs_refill DESC,
                refill_requested_at ASC NULLS LAST,
                video_count ASC,
                last_run_at ASC NULLS FIRST
            LIMIT $1
            FOR UPDATE SKIP LOCKED
        )
        UPDATE country_discovery_state s
        SET locked_until = NOW() + INTERVAL '8 minutes'
        FROM picked
        WHERE s.country = picked.country
        RETURNING s.*
        `,
        [COUNTRIES_PER_RUN]
    );

    for (const row of claimed) {
        await discoverForCountry(row);
    }

    await pruneBrokenSample();
    await pgPool.end();
}

main().catch(err => {
    console.error("WORKER FATAL |", err?.message || err);
    process.exit(1);
});
