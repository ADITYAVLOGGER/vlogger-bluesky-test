const http = require("http");

const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const admin = require("firebase-admin");
// ============================================================
// CONFIG
// ============================================================

const MASTODON_ACCESS_TOKEN =
    process.env.MASTODON_ACCESS_TOKEN || "";


const BSKY_PUBLIC_API =
    "https://api.bsky.app";

const MAX_OUTPUT_LIMIT = 20;
const SEARCH_LIMIT = 100;

const MASTODON_TIMEOUT_MS = 8000;

// ============================================================
// WARM SOCIAL FEED CACHE
// ============================================================

const WARM_SOCIAL_CACHE_TTL_MS =
    10 * 60 * 1000; // 10 minutes

const WARM_SOCIAL_CACHE_STALE_MS =
    60 * 60 * 1000; // stale fallback up to 1 hour

const WARM_SOCIAL_CACHE_LIMIT =
    600;

// ============================================================
// 🔐 FIREBASE ADMIN - SERVER SIDE ONLY
// ============================================================

const USE_FIRESTORE_CATALOG =
    process.env.USE_FIRESTORE_CATALOG === "true";

const { Pool } = require("pg");

const DATABASE_URL = cleanText(process.env.DATABASE_URL || "");
const pgPool = DATABASE_URL
    ? new Pool({
        connectionString: DATABASE_URL,
        ssl: DATABASE_URL.includes("localhost")
            ? false
            : { rejectUnauthorized: false },
        max: 5
    })
    : null;

async function initPostgresCatalog() {
    if (!pgPool) {
        console.log("ℹ️ POSTGRES DISABLED | DATABASE_URL not set (RAM-only mode)");
        return;
    }

    try {
        await pgPool.query(`
            CREATE TABLE IF NOT EXISTS indexed_videos (
                country TEXT NOT NULL,
                unique_id TEXT NOT NULL,
                provider TEXT NOT NULL,
                published_at BIGINT NOT NULL,
                payload JSONB NOT NULL,
                updated_at BIGINT NOT NULL,
                PRIMARY KEY (country, unique_id)
            );
            CREATE INDEX IF NOT EXISTS idx_indexed_videos_country_pub
                ON indexed_videos (country, published_at DESC);
        `);

                await pgPool.query(`
            DELETE FROM indexed_videos
            WHERE country = 'GLOBAL';
        `);


                await pgPool.query(`
            DELETE FROM indexed_videos
            WHERE payload::text ILIKE '%amazon.com%'
               OR payload::text ILIKE '%amzn.to%'
               OR payload::text ILIKE '%AmazonFinds%'
               OR payload::text ILIKE '%cocosonline%'
               OR payload::text ILIKE '%novelty gift%'
               OR payload::text ILIKE '%usdailydeals%'
               OR payload::text ILIKE '%promo code%'
               OR payload::text ILIKE '%add to cart%';
        `);


        const { rows } = await pgPool.query(`
            SELECT country, payload
            FROM indexed_videos
            ORDER BY published_at DESC
            LIMIT 1500
        `);

        const grouped = new Map();
        for (const row of rows) {
            const c = cleanText(row.country || "GLOBAL").toUpperCase();
            if (!grouped.has(c)) grouped.set(c, []);
            if (row.payload) grouped.get(c).push(row.payload);
        }

        for (const [country, list] of grouped.entries()) {
            saveCatalogMemory(country, list);
        }

        console.log(
            `🐘 POSTGRES CATALOG READY | loaded=${rows.length} | countries=${grouped.size}`
        );
    } catch (error) {
        console.log(
            "⚠️ POSTGRES INIT FAILED |",
            error?.message || error
        );
    }
}

async function saveCatalogPostgres(countryCode, videos = []) {
    if (!pgPool || !Array.isArray(videos) || videos.length === 0) return 0;

    const country = cleanText(countryCode || "GLOBAL").toUpperCase();
    const now = Date.now();
    let saved = 0;

    for (const item of videos) {
        if (!isSafeSocialVideo(item)) continue;
        if (!isStrictCountryMatch(country, item)) continue;

        const uniqueId = cleanText(item?.uniqueId || item?.id);
        const videoUrl = cleanText(item?.videoUrl);
        if (!uniqueId || !videoUrl) continue;

        const publishedAt = safeNumber(item?.publishedAt) || now;
        const provider = cleanText(item?.provider).toLowerCase() || "unknown";

        await pgPool.query(
            `
            INSERT INTO indexed_videos (country, unique_id, provider, published_at, payload, updated_at)
            VALUES ($1, $2, $3, $4, $5::jsonb, $6)
            ON CONFLICT (country, unique_id)
            DO UPDATE SET
                published_at = EXCLUDED.published_at,
                payload = EXCLUDED.payload,
                updated_at = EXCLUDED.updated_at
            `,
            [country, uniqueId, provider, publishedAt, JSON.stringify(item), now]
        );
        saved++;
    }

    return saved;
}


let firebaseAdminReady = false;

function initializeFirebaseAdmin() {
    try {
        const serviceAccountBase64 = String(
            process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || ""
        ).trim();

        if (!serviceAccountBase64) {
            console.error(
                "❌ FIREBASE ADMIN NOT CONFIGURED | FIREBASE_SERVICE_ACCOUNT_BASE64 missing"
            );
            return;
        }

        const serviceAccountJson = Buffer
            .from(serviceAccountBase64, "base64")
            .toString("utf8");

        const serviceAccount = JSON.parse(serviceAccountJson);

        if (
            !serviceAccount.project_id ||
            !serviceAccount.client_email ||
            !serviceAccount.private_key
        ) {
            throw new Error(
                "Service account JSON is missing required fields"
            );
        }

        if (admin.apps.length === 0) {
            admin.initializeApp({
                credential: admin.credential.cert(serviceAccount)
            });
        }

        firebaseAdminReady = true;

        console.log(
            `🔥 FIREBASE ADMIN READY | project=${serviceAccount.project_id}`
        );

    } catch (error) {
        firebaseAdminReady = false;

        console.error(
            "❌ FIREBASE ADMIN INIT FAILED |",
            error?.message || error
        );
    }
}

initializeFirebaseAdmin();




const warmSocialCache =
    new Map();

// Continue provider pagination between warm refreshes.
const warmDiscoveryCursors = new Map();

const WARM_DISCOVERY_STATE_COLLECTION =
    "vlogger_warm_discovery_state";

async function loadWarmDiscoveryCursors(countryCode) {

    const country =
        cleanText(countryCode).toUpperCase();

    const cached =
        warmDiscoveryCursors.get(country);

    if (cached) return cached;

    const fallback = {
        bluesky: null,
        mastodon: null,
        cityOffset: 0
    };

    if (!USE_FIRESTORE_CATALOG || !firebaseAdminReady) return fallback;


    try {

        const snapshot = await admin.firestore()
            .collection(WARM_DISCOVERY_STATE_COLLECTION)
            .doc(country)
            .get();

        if (!snapshot.exists) return fallback;

        const data = snapshot.data() || {};

        const state = {
            bluesky: cleanText(data.bluesky) || null,
            mastodon: cleanText(data.mastodon) || null,
            cityOffset: Math.max(
                0,
                Math.floor(Number(data.cityOffset) || 0)
            )
        };

        warmDiscoveryCursors.set(country, state);

        console.log(
            `💾 DISCOVERY CURSORS RESTORED` +
            ` | country=${country}` +
            ` | bluesky=${Boolean(state.bluesky)}` +
            ` | mastodon=${Boolean(state.mastodon)}` +
            ` | cityOffset=${state.cityOffset}`
        );

        return state;

    } catch (error) {

        console.log(
            `⚠️ DISCOVERY CURSOR LOAD FAILED` +
            ` | country=${country}` +
            ` | error=${error?.message || error}`
        );

        return fallback;
    }
}

async function saveWarmDiscoveryCursors(countryCode, cursors) {

    const country =
        cleanText(countryCode).toUpperCase();

    const state = {
    bluesky: cleanText(cursors?.bluesky) || null,
    mastodon: cleanText(cursors?.mastodon) || null,

    cityOffset: Math.max(
        0,
        Math.floor(
            Number(cursors?.cityOffset) || 0
        )
    )
};

    // Keep in-memory state even if Firestore is unavailable.
    warmDiscoveryCursors.set(country, state);

    if (!USE_FIRESTORE_CATALOG || !firebaseAdminReady) return;


    try {

        await admin.firestore()
            .collection(WARM_DISCOVERY_STATE_COLLECTION)
            .doc(country)
            .set(
                {
                    country,
bluesky: state.bluesky,
mastodon: state.mastodon,
cityOffset: state.cityOffset,

updatedAt:
    admin.firestore.FieldValue.serverTimestamp()
                },
                { merge: true }
            );

        console.log(
            `💾 DISCOVERY CURSORS SAVED` +
            ` | country=${country}` +
            ` | bluesky=${Boolean(state.bluesky)}` +
            ` | cityOffset=${state.cityOffset}` +
            ` | mastodon=${Boolean(state.mastodon)}`
        );

    } catch (error) {

        // Cursor persistence failure must not break video delivery.
        console.log(
            `⚠️ DISCOVERY CURSOR SAVE FAILED` +
            ` | country=${country}` +
            ` | error=${error?.message || error}`
        );
    }
}

// ============================================================
// MASTODON CREATOR COUNTRY CACHE
// ============================================================

const mastodonCreatorCountryCache =
    new Map();

const MASTODON_CREATOR_COUNTRY_TTL_MS =
    6 * 60 * 60 * 1000;

const MASTODON_CREATOR_COUNTRY_CACHE_LIMIT =
    5000;





// ============================================================
// BLUESKY CREATOR PROFILE CACHE
// ============================================================

const blueskyCreatorProfileCache =
    new Map();

const BLUESKY_CREATOR_PROFILE_TTL_MS =
    6 * 60 * 60 * 1000;

const BLUESKY_CREATOR_PROFILE_CACHE_LIMIT =
    5000;


function getWarmSocialCacheEntry(
    countryCode
) {

    const country =
        cleanText(
            countryCode || "GLOBAL"
        ).toUpperCase();

    return warmSocialCache.get(
        country
    ) || null;
}


function saveWarmSocialCache(
    countryCode,
    videos
) {

    const country =
        cleanText(
            countryCode || "GLOBAL"
        ).toUpperCase();

    const safeVideos =
    Array.isArray(videos)
        ? videos.filter(isSafeSocialVideo)
        : [];


    const existing =
        warmSocialCache.get(
            country
        );


   const unique = new Map();

// 1. Keep existing cached videos first
if (Array.isArray(existing?.videos)) {
    for (const item of existing.videos) {
        const id = cleanText(item?.uniqueId || item?.id);
        const videoUrl = cleanText(item?.videoUrl);
        const key = id || videoUrl;

        if (
            key &&
            videoUrl &&
            isSafeSocialVideo(item) &&
            !unique.has(key)
        ) {
            unique.set(key, item);
        }
    }
}

// 2. Append newly discovered videos
for (const item of safeVideos) {
    const id = cleanText(item?.uniqueId || item?.id);
    const videoUrl = cleanText(item?.videoUrl);
    const key = id || videoUrl;

    if (
        key &&
        videoUrl &&
        isSafeSocialVideo(item) &&
        !unique.has(key)
    ) {
        unique.set(key, item);
    }
}


    const finalVideos =
        Array.from(
            unique.values()
        )
            .slice(
                0,
                WARM_SOCIAL_CACHE_LIMIT
            );


    warmSocialCache.set(
        country,
        {
            videos:
                finalVideos,

            updatedAt:
                Date.now(),

            refreshing:
                existing?.refreshing ||
                null
        });

        if (typeof saveCatalogMemory === "function" && finalVideos.length > 0) {
    saveCatalogMemory(country, finalVideos);
}
if (typeof saveCatalogPostgres === "function" && finalVideos.length > 0) {
    void saveCatalogPostgres(country, finalVideos).catch(() => {});
}


    console.log(
        `🔥 WARM CACHE SAVED` +
        ` | country=${country}` +
        ` | size=${finalVideos.length}`
    );
}


function isWarmSocialCacheFresh(
    entry
) {

    if (
        !entry ||
        !Array.isArray(entry.videos) ||
        entry.videos.length === 0
    ) {
        return false;
    }


    return (
        Date.now() -
        Number(entry.updatedAt || 0)
    ) < WARM_SOCIAL_CACHE_TTL_MS;
}


function isWarmSocialCacheUsable(
    entry
) {

    if (
        !entry ||
        !Array.isArray(entry.videos) ||
        entry.videos.length === 0
    ) {
        return false;
    }


    return (
        Date.now() -
        Number(entry.updatedAt || 0)
    ) < WARM_SOCIAL_CACHE_STALE_MS;
}

// ============================================================
// MASTODON COUNTRY CONFIG
// ============================================================

const MASTODON_COUNTRY_CONFIG = {
    GLOBAL: {
        instances: [
            "mastodon.social",
            "mastodon.online",
            "mstdn.social"
        ]
    },

    // Sirf optional regional host overrides — baaki slots GLOBAL se auto-fill honge
    JP: {
        instances: [
            "mstdn.jp"
        ]
    }
};

function getMastodonInstances(countryCode) {

    const country =
        cleanText(countryCode || "GLOBAL")
            .toUpperCase();

    const envKey =
        `MASTODON_INSTANCES_${country}`;

    const envInstances =
        cleanText(
            process.env[envKey]
        );

    const countryOverrides =
        MASTODON_COUNTRY_CONFIG[country]?.instances || [];

    const globalDefaults =
        MASTODON_COUNTRY_CONFIG.GLOBAL.instances || [];

    const configuredInstances =
        envInstances
            ? envInstances.split(",")
            : [
                ...countryOverrides,
                ...globalDefaults
            ];

    const safeInstances =
        [
            ...new Set(
                configuredInstances
                    .map(host =>
                        cleanText(host).toLowerCase()
                    )
                    .filter(host =>
                        /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
                    )
            )
        ].slice(0, 3);

    return safeInstances.length > 0
        ? safeInstances
        : ["mastodon.social"];
}


function sendJson(
    res,
    statusCode,
    data
) {

    res.writeHead(
        statusCode,
        {
            "Content-Type":
                "application/json; charset=utf-8",

            "Cache-Control":
                "no-store",

            "Access-Control-Allow-Origin":
                "*"
        }
    );

    res.end(
        JSON.stringify(
            data,
            null,
            2
        )
    );
}

// ============================================================
// READ JSON BODY
// ============================================================

function readJsonBody(req, maxBytes = 16 * 1024) {

    return new Promise((resolve, reject) => {

        let body = "";
        let receivedBytes = 0;
        let finished = false;

        req.setEncoding("utf8");

        req.on("data", chunk => {

            if (finished) {
                return;
            }

            receivedBytes += Buffer.byteLength(
                chunk,
                "utf8"
            );

            if (receivedBytes > maxBytes) {

                finished = true;

                reject(
                    new Error("REQUEST_BODY_TOO_LARGE")
                );

                return;
            }

            body += chunk;
        });

        req.on("end", () => {

            if (finished) {
                return;
            }

            finished = true;

            if (!body.trim()) {
                resolve({});
                return;
            }

            try {

                const parsed =
                    JSON.parse(body);

                resolve(parsed);

            } catch (error) {

                reject(
                    new Error("INVALID_JSON")
                );
            }
        });

        req.on("error", error => {

            if (finished) {
                return;
            }

            finished = true;
            reject(error);
        });
    });
}


function cleanText(value) {

    if (
        typeof value !== "string"
    ) {
        return "";
    }

    return value.trim();
}


// ============================================================
// PERSISTENT CREATOR IDENTITY REGISTRY
// ============================================================

const CREATOR_REGISTRY_COLLECTION =
    "vlogger_creator_registry";

function getCreatorRegistryIdentity(provider, item) {
    const normalizedProvider =
        cleanText(provider || item?.provider).toLowerCase();

    if (!normalizedProvider) return "";

    // Mastodon IDs are instance-specific.
    // Use host + account ID to avoid cross-instance collisions.
    if (normalizedProvider === "mastodon") {
        const accountId =
            cleanText(item?.creatorAccountId);

        const host =
            cleanText(item?.creatorInstanceHost)
                .toLowerCase()
                .replace(/^https?:\/\//, "")
                .replace(/\/.*$/, "");

        if (accountId && host) {
            return `mastodon:${host}:${accountId}`;
        }
    }

    const creatorId =
        cleanText(item?.creatorId || item?.authorDid);

    return creatorId
        ? `${normalizedProvider}:${creatorId}`
        : "";
}

async function recordDiscoveredCreators(
    provider,
    countryCode,
    videos
) {
    if (
        !USE_FIRESTORE_CATALOG || !firebaseAdminReady ||

        !Array.isArray(videos) ||
        videos.length === 0
    ) {
        return;
    }

    try {

        const normalizedProvider =
            cleanText(provider).toLowerCase();

        const country =
            cleanText(countryCode).toUpperCase();

        if (!normalizedProvider) return;

        const creatorMap = new Map();

        // One registry record per unique creator.
        for (const item of videos) {

            const creatorId =
                cleanText(
                    item?.creatorId ||
                    item?.authorDid
                );

            // Never use display name as a unique identity.
            if (!creatorId) continue;

            const identity =
    getCreatorRegistryIdentity(
        normalizedProvider,
        item
    );

if (!identity) continue;

            const existing =
                creatorMap.get(identity);

            if (existing) {

                existing.videoCount++;

                existing.countryConfidence =
                    Math.max(
                        existing.countryConfidence,
                        safeNumber(
                            item?.countryScore ??
                            item?.countryConfidence
                        )
                    );
                existing.creatorCountryConfidence = Math.max(
    safeNumber(existing.creatorCountryConfidence),
    safeNumber(item?.creatorCountryConfidence)
);

if (
    cleanText(item?.creatorCountry).toUpperCase() === country &&
    (
        safeNumber(item?.creatorCountryConfidence) >= 55 ||
        existing.countryConfidence >= 55
    )
) {
    existing.creatorCountry = country;
}

                

                continue;
            }

            creatorMap.set(identity, {

                creatorId,

                creatorName:
                    cleanText(item?.creatorName) ||
                    cleanText(item?.creatorHandle),

                creatorHandle:
                    cleanText(item?.creatorHandle),

                language:
                    cleanText(item?.language),

                countryConfidence:
                    safeNumber(
                        item?.countryScore ??
                        item?.countryConfidence
                    ),

                                creatorCountry:
    (
        cleanText(item?.creatorCountry).toUpperCase() === country &&
        safeNumber(item?.creatorCountryConfidence) >= 55
    ) ||
    safeNumber(item?.countryScore ?? item?.countryConfidence) >= 55
        ? country
        : "UNKNOWN",

creatorCountryConfidence:
    Math.max(
        safeNumber(item?.creatorCountryConfidence),
        safeNumber(item?.countryScore ?? item?.countryConfidence) >= 55
            ? safeNumber(item?.countryScore ?? item?.countryConfidence)
            : 0
    ),


                creatorAccountId:
    cleanText(item?.creatorAccountId),

creatorInstanceHost:
    cleanText(item?.creatorInstanceHost),
                
                videoCount: 1
            });
        }

        const creators =
    Array.from(creatorMap.values())
        .slice(0, 30);

        if (creators.length === 0) return;

        const db = admin.firestore();

        const FieldValue =
            admin.firestore.FieldValue;

        const refs = creators.map(creator => {

            const documentId =
    Buffer.from(
        getCreatorRegistryIdentity(
            normalizedProvider,
            creator
        )
    ).toString("base64url");

            return db
                .collection(CREATOR_REGISTRY_COLLECTION)
                .doc(documentId);
        });

        // Preserve the original first-seen timestamp.
        
const DISCOVERY_COUNT_COOLDOWN_MS =
    6 * 60 * 60 * 1000;

await Promise.all(

    creators.map(async (creator, index) => {

        await db.runTransaction(
            async transaction => {

                const snapshot =
                    await transaction.get(refs[index]);

                const now = Date.now();

                const lastCountedAt =
                    snapshot.exists
                        ? snapshot.get("lastDiscoveryCountedAt")
                        : null;

                const lastCountedMs =
                    lastCountedAt?.toMillis
                        ? lastCountedAt.toMillis()
                        : 0;

                const shouldCountDiscovery =
                    !snapshot.exists ||
                    !lastCountedMs ||
                    now - lastCountedMs >=
                        DISCOVERY_COUNT_COOLDOWN_MS;

                const updates = {

                    provider: normalizedProvider,
                    creatorId: creator.creatorId,
                    creatorName: creator.creatorName,
                    creatorHandle: creator.creatorHandle,

                    creatorAccountId:
    creator.creatorAccountId || "",

creatorInstanceHost:
    creator.creatorInstanceHost || "",
                    
                    firstSeenAt:
                        snapshot.exists &&
                        snapshot.get("firstSeenAt")
                            ? snapshot.get("firstSeenAt")
                            : FieldValue.serverTimestamp(),

                    lastSeenAt:
                        FieldValue.serverTimestamp(),

                    videoCount:
                        FieldValue.increment(
                            creator.videoCount
                        ),

                    active: true
                };

                if (shouldCountDiscovery) {

                    updates.discoveryCount =
                        FieldValue.increment(1);

                    updates.lastDiscoveryCountedAt =
                        FieldValue.serverTimestamp();
                }

                                if (
    /^[A-Z]{2}$/.test(country) &&
    creator.creatorCountry === country &&
    (
        creator.creatorCountryConfidence >= 55 ||
        creator.countryConfidence >= 55
    )
) {

    updates.creatorCountries =
        FieldValue.arrayUnion(country);

    updates.creatorCountryConfidenceByCode = {
    ...(snapshot.get("creatorCountryConfidenceByCode") || {}),
    [country]: creator.creatorCountryConfidence
};
}

                if (creator.language) {
                    updates.lastLanguage = creator.language;
                }

                if (
                    /^[A-Z]{2}$/.test(country) &&
                    creator.countryConfidence >= 35
                ) {
                    updates.countryConfidenceByCode = {
    ...(snapshot.get("countryConfidenceByCode") || {}),
    [country]: creator.countryConfidence
};
                }

                if (
                    /^[A-Z]{2}$/.test(country) &&
                    creator.countryConfidence >= 60
                ) {
                    updates.countries =
                        FieldValue.arrayUnion(country);
                }

                transaction.set(
                    refs[index],
                    updates,
                    { merge: true }
                );
            }
        );
    })
);

console.log(
    `🌍 CREATOR REGISTRY UPDATED` +
    ` | provider=${normalizedProvider}` +
    ` | country=${country || "GLOBAL"}` +
    ` | creators=${creators.length}` +
    ` | discoveryCooldown=6h`
);

        console.log(
            `🌍 CREATOR REGISTRY UPDATED` +
            ` | provider=${normalizedProvider}` +
            ` | country=${country || "GLOBAL"}` +
            ` | creators=${creators.length}`
        );

    } catch (error) {

        // Registry failure must never break video delivery.
        console.error(
            "⚠️ CREATOR REGISTRY WRITE FAILED |",
            error?.message || error
        );
    }
}


// ============================================================
// SAVED CREATOR FRESH DISCOVERY (PATCH 2)
// ============================================================



async function loadSavedCreators(provider, countryCode, maxCreators = 12) {

    if (!USE_FIRESTORE_CATALOG || !firebaseAdminReady) return [];


    try {

        const country =
            cleanText(countryCode).toUpperCase();

        const PAGE_SIZE = 150;

        // Maximum 600 registry records per provider.
        // Keeps Firestore reads bounded.
        const MAX_SCAN = 900;

        const baseQuery = admin.firestore()
            .collection(CREATOR_REGISTRY_COLLECTION)
            .where(
                "provider",
                "==",
                cleanText(provider).toLowerCase()
            );

        const creators = [];

        let lastDocument = null;
        let checked = 0;
        let pages = 0;

        while (checked < MAX_SCAN) {

            let query = baseQuery.limit(
                Math.min(
                    PAGE_SIZE,
                    MAX_SCAN - checked
                )
            );

            if (lastDocument) {
                query = query.startAfter(lastDocument);
            }

            const snapshot = await query.get();

            if (snapshot.empty) {
                break;
            }

            pages++;

            checked += snapshot.size;

            lastDocument =
                snapshot.docs[snapshot.docs.length - 1];

            const matchedCreators = snapshot.docs
                .map(doc => doc.data() || {})
                .filter(item => item.active === true)
                .filter(item => {

                    if (country === "GLOBAL") {
                        return true;
                    }

                    const confidence = safeNumber(
                        item.countryConfidenceByCode?.[country]
                    );

                    const verifiedCountry =
                        Array.isArray(item.countries) &&
                        item.countries.includes(country);

                    const creatorConfidence = Math.max(
    safeNumber(item.creatorCountryConfidenceByCode?.[country]),
    safeNumber(item.creatorCountryConfidence)
);

const verifiedCreatorCountry =
    Array.isArray(item.creatorCountries) &&
    item.creatorCountries.includes(country);

return verifiedCreatorCountry ||
       creatorConfidence >= 70 ||
       verifiedCountry ||
       confidence >= 35;
                });

            creators.push(...matchedCreators);

            if (snapshot.size < PAGE_SIZE) {
                break;
            }
        }

        // Rank all matched creators after scanning.
        creators.sort((a, b) => {

            const aConfidence = safeNumber(
                a.countryConfidenceByCode?.[country]
            );

            const bConfidence = safeNumber(
                b.countryConfidenceByCode?.[country]
            );

            const aCreatorConfidence = Math.max(
    safeNumber(a.creatorCountryConfidenceByCode?.[country]),
    safeNumber(a.creatorCountryConfidence)
);

const bCreatorConfidence = Math.max(
    safeNumber(b.creatorCountryConfidenceByCode?.[country]),
    safeNumber(b.creatorCountryConfidence)
);

if (bCreatorConfidence !== aCreatorConfidence) {
    return bCreatorConfidence - aCreatorConfidence;
}

            if (bConfidence !== aConfidence) {
                return bConfidence - aConfidence;
            }

            const aSeen = a.lastSeenAt?.toMillis
                ? a.lastSeenAt.toMillis()
                : 0;

            const bSeen = b.lastSeenAt?.toMillis
                ? b.lastSeenAt.toMillis()
                : 0;

// Prefer creators not refreshed recently.
// This rotates discovery instead of repeatedly selecting
// the same recently-seen creators.
if (aSeen !== bSeen) {
    return aSeen - bSeen;
}

            return safeNumber(b.videoCount) -
                   safeNumber(a.videoCount);
        });

        const result = creators.slice(
            0,
            Math.max(1, Math.min(maxCreators, 30))
        );

        console.log(
            `🌍 COUNTRY CREATOR REGISTRY` +
            ` | country=${country}` +
            ` | provider=${provider}` +
            ` | matched=${result.length}` +
            ` | checked=${checked}` +
            ` | pages=${pages}`
        );

        return result;

    } catch (error) {

        console.log(
            `⚠️ SAVED CREATOR READ FAILED | provider=${provider} | ${error?.message || error}`
        );

        return [];
    }
}



async function fetchSavedBlueskyCreatorPosts(countryCode) {

    const creators =
    await loadSavedCreators(
        "bluesky",
        countryCode,
        30
    );

    const batches = await Promise.all(
        creators.map(async creator => {

            const did = cleanText(creator.creatorId);
            if (!did) return [];

            try {
                const response = await blueskyGet(
                    "app.bsky.feed.getAuthorFeed",
                    {
                        actor: did,
                        limit: 12,
                        filter: "posts_no_replies"
                    }
                );

                if (!response.ok) return [];

                const data = await response.json();

                const savedCountry =
    cleanText(countryCode).toUpperCase();

const savedCreatorConfidence = Math.max(
    safeNumber(
        creator.creatorCountryConfidenceByCode?.[savedCountry]
    ),
    creator.creatorCountries?.includes(savedCountry)
        ? 70
        : 0
);

const verifiedSavedCountry =
    creator.creatorCountries?.includes(savedCountry) &&
    savedCreatorConfidence >= 70
        ? savedCountry
        : "UNKNOWN";

return (Array.isArray(data?.feed) ? data.feed : [])
    .map(item => item?.post)
    .filter(post =>
        post?.uri &&
        post?.author?.did === did
    )
    .map(post => ({
        ...post,
        _vloggerSavedCreatorCountry: verifiedSavedCountry,
        _vloggerSavedCreatorCountryConfidence:
            savedCreatorConfidence
    }));

            } catch (error) {
                console.log(
                    `⚠️ SAVED BLUESKY FETCH FAILED | did=${did} | ${error?.message || error}`
                );
                return [];
            }
        })
    );

    const unique = new Map();

    for (const post of batches.flat()) {
        const id = cleanText(post?.uri);
        if (id && !unique.has(id)) unique.set(id, post);
    }

    console.log(
    `🐘 SAVED CREATOR DISCOVERY` +
    ` | country=${countryCode}` +
    ` | creators=${creators.length}` +
    ` | statuses=${unique.size}` +
    ` | creatorNames=${creators.map(c => cleanText(c.creatorHandle || c.creatorId)).join(",")}`
);

    return Array.from(unique.values());
}


async function fetchSavedMastodonCreatorStatuses(countryCode) {

    const creators =
    await loadSavedCreators(
        "mastodon",
        countryCode,
        30
    );

    const batches = await Promise.all(
        creators.map(async creator => {

            const accountId = cleanText(creator.creatorAccountId);
            const host = cleanText(creator.creatorInstanceHost).toLowerCase();

            if (!accountId || !/^[a-z0-9.-]+$/.test(host)) {
                return [];
            }

            const controller = new AbortController();

            const timeout = setTimeout(
                () => controller.abort(),
                MASTODON_TIMEOUT_MS
            );

            try {
                const url =
                    `https://${host}/api/v1/accounts/${encodeURIComponent(accountId)}/statuses?only_media=true&exclude_reblogs=true&limit=15`;

                const response = await fetch(url, {
                    method: "GET",
                    headers: {
                        Accept: "application/json",
                        "User-Agent": "Vlogger/1.0"
                    },
                    signal: controller.signal
                });

                if (!response.ok) return [];

               
const data = await response.json();

const savedCountry =
    cleanText(countryCode).toUpperCase();

const savedCreatorConfidence = Math.max(
    safeNumber(
        creator.creatorCountryConfidenceByCode?.[savedCountry]
    ),
    creator.creatorCountries?.includes(savedCountry)
        ? 70
        : 0
);

const verifiedSavedCountry =
    Array.isArray(creator.creatorCountries) &&
    creator.creatorCountries.includes(savedCountry) &&
    savedCreatorConfidence >= 70
        ? savedCountry
        : "UNKNOWN";

return (Array.isArray(data) ? data : [])
    .map(status => ({
        ...status,
        _instanceHost: host,
        _vloggerSavedCreatorCountry: verifiedSavedCountry,
        _vloggerSavedCreatorCountryConfidence:
            savedCreatorConfidence
    }));


            } catch (error) {
                console.log(
                    `⚠️ SAVED MASTODON FETCH FAILED | host=${host} | ${error?.message || error}`
                );
                return [];

            } finally {
                clearTimeout(timeout);
            }
        })
    );

    const unique = new Map();

    for (const status of batches.flat()) {
        const id = cleanText(status?.id);
        if (id && !unique.has(id)) unique.set(id, status);
    }

    console.log(
        `🐘 SAVED CREATOR DISCOVERY | country=${countryCode} | creators=${creators.length} | statuses=${unique.size}`
    );

    return Array.from(unique.values());
}

// ============================================================
// CHECK VERIFIED COMMERCIAL PERMISSION (PRODUCTION READY)
// ============================================================
// ```[cite: 1]

// ### Ab kya karein?
// 1. Apni `server.js` file me is code ko save karein[cite: 1].
// 2. Server ko restart karein (`node server.js` ya `pm2 restart all`)[cite: 1].
// 3. Apne app ya browser me check karein, ab saari videos bina kisi license restriction ke fetch ho jayengi[cite: 1]!

function safeNumber(value) {

    const number =
        Number(value);

    return Number.isFinite(number)
        ? number
        : 0;
}


function sleep(ms) {

    return new Promise(
        resolve =>
            setTimeout(
                resolve,
                ms
            )
    );
}


// ============================================================
// BLUESKY LOGIN
// ============================================================



// ============================================================
// GET CACHED BLUESKY SESSION
// ============================================================



// ============================================================
// AUTHENTICATED BLUESKY REQUEST
// ============================================================


async function blueskyGet(
    path,
    params = {},
    timeoutMs = 6000
) {
    const searchParams = new URLSearchParams();

    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== "") {
            searchParams.set(key, String(value));
        }
    }

    const query = searchParams.toString();
    const url =
        `${BSKY_PUBLIC_API}/xrpc/${path}` +
        (query ? `?${query}` : "");

    const controller = new AbortController();
    const timeout = setTimeout(
        () => controller.abort(),
        timeoutMs
    );

    console.log(
        `🌐 BLUESKY PUBLIC REQUEST | path=${path}`
    );

    try {
        return await fetch(url, {
            method: "GET",
            headers: {
                "Accept": "application/json",
                "User-Agent": "Vlogger/1.0"
            },
            signal: controller.signal
        });
    } finally {
        clearTimeout(timeout);
    }
}


// ============================================================
// FETCH BLUESKY CREATOR PROFILE
// ============================================================

async function fetchBlueskyCreatorProfile(did) {

    const creatorDid =
        cleanText(did);

    if (!creatorDid) return null;

    const now = Date.now();

    const cached =
        blueskyCreatorProfileCache.get(creatorDid);

    if (
        cached &&
        now - cached.updatedAt <
            BLUESKY_CREATOR_PROFILE_TTL_MS
    ) {
        return cached.profile;
    }

    try {

        const response =
            await blueskyGet(
                "app.bsky.actor.getProfile",
                {
                    actor: creatorDid
                }
            );

        if (!response.ok) {
            return null;
        }

        const data =
            await response.json();

        if (
            !data ||
            typeof data !== "object" ||
            !data.did
        ) {
            return null;
        }

        const profile = {
            did: cleanText(data.did),
            handle: cleanText(data.handle),
            displayName: cleanText(data.displayName),
            description: cleanText(data.description)
        };

        if (
            blueskyCreatorProfileCache.size >=
            BLUESKY_CREATOR_PROFILE_CACHE_LIMIT
        ) {

            const oldestKey =
                blueskyCreatorProfileCache.keys()
                    .next()
                    .value;

            if (oldestKey) {
                blueskyCreatorProfileCache.delete(oldestKey);
            }
        }

        blueskyCreatorProfileCache.set(
            creatorDid,
            {
                profile,
                updatedAt: now
            }
        );

        return profile;

    } catch (error) {

        console.log(
            `⚠️ BLUESKY PROFILE FETCH FAILED` +
            ` | did=${creatorDid}` +
            ` | error=${error.message}`
        );

        return null;
    }
}


function encodeBlueskyCursor(cursorMap) {

    try {

        const json =
            JSON.stringify(
                cursorMap || {}
            );

        return Buffer
            .from(
                json,
                "utf8"
            )
            .toString(
                "base64url"
            );

    } catch (error) {

        console.log(
            "❌ BLUESKY CURSOR ENCODE FAILED",
            error?.message || error
        );

        return null;
    }
}


function decodeBlueskyCursor(cursor) {

    if (!cursor) {
        return {};
    }

    try {

        const json =
            Buffer
                .from(
                    String(cursor),
                    "base64url"
                )
                .toString(
                    "utf8"
                );

        const parsed =
            JSON.parse(json);

        if (
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed)
        ) {
            return {};
        }

        return parsed;

    } catch (error) {

        console.log(
            "⚠️ INVALID BLUESKY CURSOR - STARTING FRESH"
        );

        return {};
    }
}


// ============================================================
// BLUESKY SEARCH
// ============================================================

async function searchPosts(
    query,
    until = null,
    lang = ""
) {

    const params = {
        q: query,
        sort: "latest",
        limit: SEARCH_LIMIT
    };

    const safeLang = cleanText(lang).toLowerCase();
    if (/^[a-z]{2,3}$/.test(safeLang) && safeLang !== "en") {
        params.lang = safeLang;
    }



    /*
     * IMPORTANT:
     *
     * Bluesky native cursor use NAHI karna.
     *
     * Public API first page works,
     * lekin native cursor requests 403 de rahi hain.
     *
     * Next page ke liye previous search ke
     * oldest post se pehle search karenge.
     */
    if (until) {
        params.until = String(until);
    }


    console.log(
        `🔎 BLUESKY SEARCH` +
        ` | query=${query}` +
        ` | until=${until || "LATEST"}`
    );


    try {

        const response =
            await blueskyGet(
                "app.bsky.feed.searchPosts",
                params
            );


        const responseText =
            await response.text();


        // ====================================================
        // HTTP ERROR
        // ====================================================

        if (!response.ok) {

            console.log(
                `❌ BLUESKY SEARCH HTTP ERROR` +
                ` | query=${query}` +
                ` | status=${response.status}` +
                ` | until=${until || "LATEST"}` +
                ` | body=${responseText.slice(0, 300)}`
            );


            return {
                query,
                status: response.status,
                posts: [],
                nextUntil: until || null,
                hasMore: false
            };
        }


        // ====================================================
        // JSON
        // ====================================================

        let data;

        try {

            data =
                JSON.parse(
                    responseText
                );

        } catch (error) {

            console.log(
                `❌ BLUESKY INVALID JSON` +
                ` | query=${query}` +
                ` | body=${responseText.slice(0, 300)}`
            );


            return {
    query,
    status: 0,
    posts: [],
    nextUntil: until || null,
    hasMore: false
};
        }


        const posts =
            Array.isArray(data?.posts)
                ? data.posts
                : [];


        // ====================================================
        // FIND OLDEST POST
        // ====================================================

        let oldestTimestamp = null;


        for (const post of posts) {

            /*
             * Prefer indexedAt because search ordering
             * is based on indexed/searchable records.
             *
             * Fallback to record.createdAt.
             */

            const rawDate =
                cleanText(post?.indexedAt) ||
                cleanText(post?.record?.createdAt);


            if (!rawDate) {
                continue;
            }


            const time =
                Date.parse(rawDate);


            if (!Number.isFinite(time)) {
                continue;
            }


            if (
                oldestTimestamp === null ||
                time < oldestTimestamp
            ) {

                oldestTimestamp = time;
            }
        }


        /*
         * Move boundary slightly backwards so the next
         * request doesn't sit on exactly the same timestamp.
         */
        const nextUntil =
            oldestTimestamp !== null
                ? new Date(
                    oldestTimestamp - 1
                ).toISOString()
                : null;


        /*
         * SEARCH_LIMIT results aaye hain to older results
         * likely available hain.
         *
         * Kam results aaye => is query ko exhausted
         * consider kar sakte hain.
         */
    

const currentUntilMs =
    until
        ? Date.parse(until)
        : null;

const nextUntilMs =
    nextUntil
        ? Date.parse(nextUntil)
        : null;


/*
 * Continue only when time boundary actually moves
 * backwards.
 *
 * Isse same result/timestamp par query forever
 * loop nahi karegi.
 */
const boundaryMovedBackward =
    until === null ||
    (
        Number.isFinite(currentUntilMs) &&
        Number.isFinite(nextUntilMs) &&
        nextUntilMs < currentUntilMs
    );


const hasMore =
    posts.length > 0 &&
    nextUntil !== null &&
    boundaryMovedBackward;

        console.log(
            `✅ BLUESKY SEARCH` +
            ` | query=${query}` +
            ` | status=${response.status}` +
            ` | posts=${posts.length}` +
            ` | nextUntil=${nextUntil || "NONE"}` +
            ` | hasMore=${hasMore}`
        );


        return {
            query,
            status: response.status,
            posts,
            nextUntil,
            hasMore
        };


    } catch (error) {

        console.log(
            `❌ BLUESKY SEARCH FAILED` +
            ` | query=${query}` +
            ` | error=${error?.message || error}`
        );


        return {
            query,
            status: 0,
            posts: [],
            nextUntil: until || null,
            hasMore: false
        };
    }
}

// ============================================================
// BLUESKY VIDEO FEED DISCOVERY
// ============================================================

const BLUESKY_VIDEO_FEED =
    "at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/whats-hot";

async function fetchBlueskyVideoFeed(
    cursor = null,
    limit = 50
) {

    const params = {

        feed:
            BLUESKY_VIDEO_FEED,

        limit:
            Math.min(
                Math.max(
                    Number(limit) || 50,
                    1
                ),
                100
            )
    };


    if (cursor) {

        params.cursor =
            String(cursor);
    }


    console.log(
        `🎥 BLUESKY VIDEO FEED REQUEST` +
        ` | cursor=${cursor ? "CONTINUE" : "FIRST"}` +
        ` | limit=${params.limit}`
    );


    try {

        const response =
            await blueskyGet(
                "app.bsky.feed.getFeed",
                params
            );


        const responseText =
            await response.text();


        if (!response.ok) {

            console.log(
                `❌ BLUESKY VIDEO FEED HTTP ERROR` +
                ` | status=${response.status}` +
                ` | body=${responseText.slice(0, 300)}`
            );


            return {

                status:
                    response.status,

                posts: [],

                cursor:
                    null,

                hasMore:
                    false
            };
        }


        let data;


        try {

            data =
                JSON.parse(
                    responseText
                );

        } catch (error) {

            console.log(
                `❌ BLUESKY VIDEO FEED INVALID JSON` +
                ` | body=${responseText.slice(0, 300)}`
            );


            return {

                status:
                    response.status,

                posts: [],

                cursor:
                    null,

                hasMore:
                    false
            };
        }


        const feed =
            Array.isArray(
                data?.feed
            )
                ? data.feed
                : [];


        const posts =
            feed
                .map(
                    item =>
                        item?.post
                )
                .filter(Boolean);


        const nextCursor =
            cleanText(
                data?.cursor
            ) || null;


        console.log(
            `✅ BLUESKY VIDEO FEED` +
            ` | status=${response.status}` +
            ` | posts=${posts.length}` +
            ` | nextCursor=${nextCursor ? "YES" : "NONE"}`
        );


        return {

            status:
                response.status,

            posts,

            cursor:
                nextCursor,

            hasMore:
                Boolean(
                    nextCursor
                )
        };


    } catch (error) {

        console.log(
            `❌ BLUESKY VIDEO FEED FAILED` +
            ` | error=${error?.message || error}`
        );


        return {

            status: 0,

            posts: [],

            cursor: null,

            hasMore: false
        };
    }
}

// ============================================================
// COUNTRY SEARCH QUERIES
// ============================================================


function getRotatingCountryQueryBatch(
    countryCode,
    allQueries,
    batchSize = 10
) {
    const queries = [
        ...new Set(
            (Array.isArray(allQueries) ? allQueries : [])
                .map(query => cleanText(query).toLowerCase())
                .filter(Boolean)
        )
    ];

    if (queries.length <= batchSize) {
        return queries;
    }

    // Rotate query batch every 6 hours.
        const rotationWindow = Math.floor(
        Date.now() / (2 * 60 * 1000)
    );


    const countrySeed = String(countryCode || "")
        .toUpperCase()
        .split("")
        .reduce((total, char) => total + char.charCodeAt(0), 0);

    const startIndex =
        (rotationWindow * batchSize + countrySeed) % queries.length;

    const selected = [];

    for (let i = 0; i < batchSize; i++) {
        selected.push(
            queries[(startIndex + i) % queries.length]
        );
    }

    console.log(
        `🔄 COUNTRY QUERY ROTATION` +
        ` | country=${countryCode}` +
        ` | total=${queries.length}` +
        ` | selected=${selected.length}` +
        ` | window=${rotationWindow}`
    );

    return selected;
}

function getDynamicCountryTags(countryCode) {
    const code = cleanText(countryCode).toUpperCase();
    const countryName = getCountryDisplayName(code);

    const compactCountry = countryName
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]/g, "");

    const cityBatch = getCountryCityBatch(code, 0, 12);
    const cityTags = (cityBatch.cities || [])
        .map(city =>
            cleanText(city?.name)
                .toLowerCase()
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "")
                .replace(/[^a-z0-9]/g, "")
        )
        .filter(slug => slug.length >= 3)
        .map(slug => `#${slug}vlog`);

    return [
        ...new Set([
            ...(compactCountry
                ? [
                    `#${compactCountry}vlog`,
                    `#${compactCountry}daily`,
                    `#dailyvlog${compactCountry}`,
                    `#${compactCountry}food`,
                    `#${compactCountry}travel`
                ]
                : []),
            ...cityTags,
            "#dailyvlog",
            "#minivlog",
            "#dayinmylife"
        ])
    ];
}




function getCountryQueries(countryCode) {

    const code =
        cleanText(countryCode).toUpperCase();

    const countryName =
        getCountryDisplayName(code);

    if (!countryName) {

        return getRotatingCountryQueryBatch(
            "GLOBAL",
            [
                "daily vlog",
                "day in my life",
                "mini vlog",
                "daily routine",
                "morning routine",
                "lifestyle vlog",
                "weekend vlog",
"city walk vlog",
"food vlog",
"lifestyle daily"

            ],
            8
        );
    }

    const compactCountry =
        countryName
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]/g, "");

    const phraseQueries = [

        `${countryName} vlog`,
        `${countryName} daily vlog`,
        `${countryName} day in my life`,
        `${countryName} mini vlog`,
        `${countryName} lifestyle vlog`,
        `${countryName} food vlog`,
        `${countryName} travel vlog`,
        `${countryName} morning routine`

    ];

      const universalProfile = getUniversalCountryProfile(code);
    const dynamicOffset = Math.floor(Date.now() / (10 * 60 * 1000)) * 6;
    const cityBatch = getCountryCityBatch(code, dynamicOffset, 6);

    const cityNames = (cityBatch.cities || [])
        .map(city => cleanText(city?.name))
        .filter(Boolean);

    const universalCandidates = [
        ...phraseQueries,
        universalProfile.nativeName ? `${universalProfile.nativeName} vlog` : "",
        universalProfile.nativeName || "",
        ...cityNames.map(city => `${city} vlog`)
    ].filter(Boolean);

    const finalQueries = getRotatingCountryQueryBatch(
        code,
        universalCandidates,
        8
    );

    console.log(
        `🌍 COUNTRY QUERY GENERATOR` +
        ` | country=${code}` +
        ` | total=${finalQueries.length}`
    );

    return finalQueries;

}


// ============================================================
// BLUESKY VIDEO EXTRACTION
// ============================================================

function extractVideo(post) {

    const embed =
        post?.embed;

    if (!embed) {
        return null;
    }

    /*
     * Bluesky video view can expose
     * the playable HLS playlist directly.
     */

    const playlist =
        cleanText(
            embed?.playlist
        ) ||
        cleanText(
            embed?.video?.playlist
        );

    if (!playlist) {
        return null;
    }

    const thumbnail =
        cleanText(
            embed?.thumbnail
        ) ||
        cleanText(
            embed?.video?.thumbnail
        ) ||
        null;

    return {
        playlist,
        thumbnail
    };
}


// ============================================================
// BLUESKY POST TEXT
// ============================================================

function getPostText(post) {

    return cleanText(
        post?.record?.text
    );
}


// ============================================================
// BLUESKY HARD NON-VLOG FILTER
// ============================================================

function containsBlockedContent(text) {

    const value =
        String(text || "")
            .toLowerCase()
            .replace(/[_#./\\|]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();


    // ========================================================
    // NORMAL BLOCKED PHRASES
    // ========================================================

    const blockedPhrases = [

        // ----------------------------------------------------
        // NEWS / POLITICS
        // ----------------------------------------------------

        "breaking news",
        "breaking:",
        "election",
        "politics",
        "political",
        "president",
        "prime minister",
        "government",
        "protester",
        "protesters",
        "parliament",

        // ----------------------------------------------------
        // GAMING
        // ----------------------------------------------------

        "gameplay",
        "walkthrough",
        "gaming stream",
        "let's play",
        "lets play",

        // ----------------------------------------------------
        // TUTORIALS / COURSES
        // ----------------------------------------------------

        "tutorial video",
"step by step tutorial",
"how-to guide",
"online course",
"course lesson",
"full lecture",
        // ----------------------------------------------------
        // REVIEWS
        // ----------------------------------------------------

        "unboxing",
        "product review",
        "tech review",

        // ----------------------------------------------------
        // MOVIES / COPIED ENTERTAINMENT
        // ----------------------------------------------------

        "movie trailer",
        "official trailer",
        "full movie",
        "episode ",
        "season ",
        "music video",
        "official music",

        // ----------------------------------------------------
        // PODCAST / INTERVIEW
        // ----------------------------------------------------

        "podcast",
        "full interview",

        // ----------------------------------------------------
        // SCREEN / DEMO
        // ----------------------------------------------------

        "screen recording",
        "software demo",
        "app demo",

        // ----------------------------------------------------
// EXTERNAL VIDEO / REPOST PROMOTION
// ----------------------------------------------------

"full video on youtube",
"watch full video on youtube",
"watch on youtube",
"full video on yt",
"watch full video on yt",
"full video on youtu.be",

"subscribe to youtube",
"subscribe on youtube",
"subscribe to my youtube",

"youtube channel",
"youtube.com/watch",
"youtu.be/",

"x.com/",
"twitter.com/",

        // ----------------------------------------------------
        // EXPLICIT / ADULT CONTENT
        // ----------------------------------------------------

        "porn",
        "porno",
        "pornography",
        "nsfw",
        "nude",
        "nudes",
        "nudity",
        "xxx",
        "onlyfans",

        "incest",
        "momcest",

        "mother son",
        "mother-son",

        "father daughter",
        "father-daughter",

        "brother sister",
        "brother-sister",

        "stepmom",
        "stepson",
        "stepdaughter",
        "stepfather",
        "stepbrother",
        "stepsister",

        "big boobs",
        "bigboobs",

        "fetish",
        "bdsm",
        "horny",
        "erotic",
        "erotica"
    ];


    if (
        blockedPhrases.some(
            phrase =>
                value.includes(phrase)
        )
    ) {

        return true;
    }


    // ========================================================
    // WORD-BOUNDARY SENSITIVE TERMS
    //
    // "sex" ko includes() se check nahi karenge,
    // warna "Sussex" jaisi innocent string block ho sakti hai.
    // ========================================================

    const blockedWordPatterns = [

        /\bsex\b/i,
        /\bsexual\b/i,
        /\bsexy\b/i,

        /\bboobs?\b/i,
        /\bbreasts?\b/i,

        /\bnaked\b/i,

        /\bexplicit\b/i
    ];


    if (
        blockedWordPatterns.some(
            pattern =>
                pattern.test(value)
        )
    ) {

        return true;
    }


    return false;
}


// ============================================================
// PRODUCTION ADULT CONTENT HARD BLOCK
// Text/metadata based safety layer. Fail-closed for known terms.
// ============================================================


// ============================================================
// CREATOR BLOCKLIST + PRODUCTION ADULT CONTENT HARD BLOCK
// Text/metadata moderation only; it cannot inspect video frames.
// ============================================================

// Exact creator identity block.
const BLOCKED_CREATOR_IDENTITIES = new Set([
    "18sexualfuntm",
    "didplczpbnudmfsxox2lz4hnwa55kv"
]);


function normalizeCreatorIdentity(value = "") {
    return String(value || "")
        .normalize("NFKC")
        .replace(/[Ɛɛ]/g, "e")
        .replace(/[є]/g, "e")
        .replace(/[х]/g, "x")
        .replace(/[α]/g, "a")
        .replace(/[υ]/g, "u")
        .replace(/[с]/g, "c")
        .replace(/[ο]/g, "o")
        .replace(/[і]/g, "i")
        .replace(/[е]/g, "e")
        .replace(/[а]/g, "a")
        .replace(/[т]/g, "t")
        .replace(/[м]/g, "m")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "");
}

function isBlockedCreatorIdentity(...values) {
    return values.some(value => {
        const normalized = normalizeCreatorIdentity(value);
        return normalized && BLOCKED_CREATOR_IDENTITIES.has(normalized);
    });
}

function isBlockedCreator(item) {
    if (!item || typeof item !== "object") return false;

    return isBlockedCreatorIdentity(
        item.creatorName,
        item.creatorHandle,
        item.handle,
        item.username,
        item.displayName,
        item.creatorId,
        item.authorDid
    );
}

function isAdultContent(text = "") {

    const rawValue = String(text || "")
    .normalize("NFKC")
    .replace(/[Ɛɛ]/g, "e")
    .replace(/[\u200B-\u200D\uFEFF]/g, "");

    // Explicit 18+ creator/content indicators
    if (
        /(^|[^0-9])18\s*\+([^0-9]|$)/i.test(rawValue) ||
        /\b18\s*plus\b/i.test(rawValue) ||
        /\b18plus\b/i.test(rawValue)
    ) {
        return true;
    }

    const value = rawValue
        .toLowerCase()
        .replace(/[_#./\\|]+/g, " ")
        .replace(/[^\p{L}\p{N}\s-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();

    if (!value) return false;

    const blockedPhrases = [
        "porn",
        "porno",
        "pornography",
        "adult content",
        "adult video",
        "sex video",
        "sex tape",
        "sexual content",
        "sexual services",
        "onlyfans",
        "only fans",
        "nsfw",
        "not safe for work",
        "nude video",
        "nude photos",
        "nudes",
        "nudity",
        "explicit video",
        "explicit content",
        "erotic video",
        "erotic content",
        "xxx video",
        "live cam",
        "webcam sex",
        "cam girl",
        "camgirl",
        "fetish",
        "bdsm",
        "hentai",
        "incest",
        "rape fantasy",
        "sexual roleplay",
        "chudai",
        "nangi video",
        "ashleel video",
        "अश्लील",
                "adult creator",
        "adult model",
        "adult entertainment",
        "sex worker",
        "sex work",
        "escort service",
        "escort",
        "sexual services",
        "explicit photos",
        "adult subscription",
        "नग्न वीडियो",
        "सेक्स वीडियो"
    ];

    if (blockedPhrases.some(phrase => value.includes(phrase))) {
        return true;
    }

    const blockedPatterns = [
        /\bsex\b/i,
        /\bsexual\b/i,
        /\bporn(?:s|ographic)?\b/i,
        /\bnudes?\b/i,
        /\bnaked\b/i,
        /\bnudity\b/i,
        /\bnsfw\b/i,
        /\bxxx\b/i,
        /\bboobs?\b/i,
        /\bbreasts?\b/i,
        /\bgenitals?\b/i,
        /\bpenis\b/i,
        /\bvagina\b/i,
        /\bmasturbat(?:e|ion|ing)\b/i,
        /\borgasm\b/i,
        /\bfuck(?:ing)?\b/i
    ];

    return blockedPatterns.some(pattern => pattern.test(value));
}


// ============================================================
// RECHECK NORMALIZED VIDEOS BEFORE CACHE / API RESPONSE
// ============================================================

function isCommercialSpamText(text = "", authorMeta = "") {
    const combinedText = String(text || "").toLowerCase();
    const combinedAuthor = String(authorMeta || "").toLowerCase();

    const spamTextPatterns = [
        /\b(?:amazon\.[a-z.]{2,6}|amzn\.to|flipkart\.com|myntra\.com|meesho\.com|shopify\.com|myshopify\.com|etsy\.com|aliexpress\.com|temu\.com|ebay\.com|walmart\.com|target\.com)\b/i,
        /\/dp\/[a-z0-9]{8,12}\b/i,
        /#(?:amazonfinds|amazonmusthaves|tiktokmademebuyit|affiliatelink|affiliate|commissionsearned|dailydeals|deals|flashsale|shopnow|giftideas|noveltygift)\b/i,
        /\b(?:novelty gift|great gift for|perfect gift for|gift for .+ lovers|shop now|buy now|order now|add to cart|promo code|discount code|coupon code|limited time deal|flash sale|affiliate link|paid link|commission earned|link in bio to buy)\b/i,
        /\b(?:www\.)?[a-z0-9-]+\.(?:net|com|shop|store)\b.*\b(?:gift|mug|shirt|hoodie|bra|deal|sale|shop|store|cart)\b/i
    ];

    const spamAuthorPatterns = [
        /\b(?:deals|dailydeals|shop|store|boutique|coupon|coupons|discounts?|bargain|finds|mart|mall|outlet|merch|gifts?)\b/i
    ];

    return (
        spamTextPatterns.some(pattern => pattern.test(combinedText)) ||
        spamAuthorPatterns.some(pattern => pattern.test(combinedAuthor))
    );
}


function isSafeSocialVideo(item) {

    if (!item || typeof item !== "object") {
        return false;
    }
    // Provider safety flags must never be ignored.
if (
    item.sensitive === true ||
    item.nsfw === true ||
    item.isAdult === true ||
    item.adult === true
) {
    return false;
}

if (isBlockedCreator(item)) {
    return false;
}


    const commercialCheckText = [
    item.title,
    item.description,
    item.caption,
    item.originalPostUrl,
    Array.isArray(item.tags) ? item.tags.join(" ") : ""
].filter(Boolean).join(" ");

const commercialAuthorMeta = [
    item.creatorName,
    item.creatorHandle,
    item.creatorId
].filter(Boolean).join(" ");

if (isCommercialSpamText(commercialCheckText, commercialAuthorMeta)) {
    return false;
}


   const metadata = [
    item.title,
    item.description,
    item.caption,
    item.creatorName,
    item.creatorId,
    item.creatorHandle,
    item.contentWarning,
    item.spoilerText,
    item.spoiler_text,
    item.mediaDescription,

    Array.isArray(item.tags)
        ? item.tags.join(" ")
        : "",

    Array.isArray(item.labels)
        ? item.labels.map(
            label => label?.val || label?.name || ""
        ).join(" ")
        : ""
].filter(Boolean).join(" ");

return !isAdultContent(metadata);
}


function containsBlueskyJunk(
    post
) {

    const text =
        getPostText(post);

    const value =
        String(text || "")
            .toLowerCase()
            .replace(/\s+/g, " ")
            .trim();

const blueskyAuthorMeta = [
    post?.author?.handle,
    post?.author?.displayName
].filter(Boolean).join(" ");

if (isCommercialSpamText(value, blueskyAuthorMeta)) {
    return true;
}

    
    const corporateAnnouncementPatterns = [
    /\b(?:advisory|security|technology)\s+solutions\s+(?:director|officer|manager|lead)\b.{0,120}\b(?:talks? with|speaks? with|joins?)\b/i,

    /\b(?:advisory|solutions|security|technology)\s+(?:director|officer|manager|lead)\b.{0,120}\b(?:talks? with|speaks? with|joins?)\b/i,

    /\b(?:today show|morning show|news show)\b.{0,100}\b(?:watch now|advisory|director|spokesperson)\b/i,

    /\b(?:our company|our organisation|our organization)\b.{0,80}\b(?:announces|launches|introduces|offers)\b/i
];

if (corporateAnnouncementPatterns.some(pattern => pattern.test(value))) {
    return true;
}
    
    const author =
        post?.author || {};


    const displayName =
        cleanText(
            author?.displayName
        )
            .toLowerCase();


    const handle =
        cleanText(
            author?.handle
        )
            .toLowerCase();


    // ========================================================
    // 1. OBVIOUS BOT / MIRROR ACCOUNT
    // ========================================================

    const obviousBotNames = [
        "x bot",
        "twitter bot",
        "twitter mirror",
        "x mirror"
    ];


    if (
        obviousBotNames.some(
            name =>
                displayName === name ||
                handle === name
        )
    ) {

        return true;
    }


    // ========================================================
    // 2. X / TWITTER STATUS MIRROR
    // ========================================================

    if (
        /https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/[^/\s]+\/status\/\d+/i
            .test(value)
    ) {

        return true;
    }


    // ========================================================
    // 3. MIRROR-STYLE GENERATED HASHTAGS
    //
    // Example:
    // #x-marc_louvion
    // ========================================================

    if (
        /(?:^|\s)#x-[a-z0-9_.-]+/i
            .test(value)
    ) {

        return true;
    }


    // ========================================================
    // 4. EXTERNAL FULL-VIDEO PROMOTION
    // ========================================================

    const externalPromoPatterns = [

        /\bfull\s+video\s+on\s+(?:youtube|yt)\b/i,

        /\bwatch\s+(?:the\s+)?full\s+video\s+on\s+(?:youtube|yt)\b/i,

        /\bwatch\s+on\s+youtube\b/i,

        /\bsubscribe\s+(?:to|on)\s+(?:my\s+)?youtube\b/i
    ];


    if (
        externalPromoPatterns.some(
            pattern =>
                pattern.test(value)
        )
    ) {

        return true;
    }


    // ========================================================
    // 5. LINK-DOMINATED REPOST
    //
    // IMPORTANT:
    // Normal creator with one link should NOT be blocked.
    // Only very low-original-text posts are blocked.
    // ========================================================

    const urls =
        value.match(
            /https?:\/\/\S+/gi
        ) || [];


    if (
        urls.length > 0
    ) {

        const withoutUrls =
            value
                .replace(
                    /https?:\/\/\S+/gi,
                    " "
                )
                .replace(
                    /@[a-z0-9_.-]+/gi,
                    " "
                )
                .replace(
                    /#[a-z0-9_.-]+/gi,
                    " "
                )
                .replace(
                    /[^\p{L}\p{N}\s]/gu,
                    " "
                )
                .replace(
                    /\s+/g,
                    " "
                )
                .trim();


        /*
         * Link + almost no original text =
         * likely mirror/repost/promo.
         *
         * Genuine vlog captions with meaningful text survive.
         */
        if (
            withoutUrls.length < 4

        ) {

            return true;
        }
    }


    return false;
}


// ============================================================
// BLUESKY VLOG SCORE
// ============================================================

function calculateVlogScore(post) {

    const text =
        normalizeSignalText(
            getPostText(post)
        );

    if (!text) {
        return 0;
    }


    // ========================================================
    // HARD BLOCK
    // ========================================================

    // ----------------------------------------------------
// PRODUCTION ADULT + EXISTING HARD BLOCK
// ----------------------------------------------------

const blueskyModerationText = [
    text,
    post?.author?.handle,
    post?.author?.displayName,
    Array.isArray(post?.labels)
        ? post.labels.map(label => label?.val || "").join(" ")
        : "",
    Array.isArray(post?.author?.labels)
        ? post.author.labels.map(label => label?.val || "").join(" ")
        : ""
].filter(Boolean).join(" ");

if (isBlockedCreatorIdentity(
    post?.author?.displayName,
    post?.author?.handle,
    post?.author?.did
) ||
    isAdultContent(blueskyModerationText) ||
    containsBlockedContent(text)
) {
    return 0;
}


    let score = 10;


    // ========================================================
    // 1. STRONG VLOG SIGNALS
    // ========================================================

    const strongSignals = [

        "vlog",
        "vlogging",
        "daily vlog",
        "mini vlog",
        "travel vlog",
        "food vlog",
        "weekend vlog",

        // Hindi / Indian discovery
        "व्लॉग",
        "मिनी व्लॉग"
    ];


    // ========================================================
    // 2. PERSONAL LIFE / DAILY-LIFE SIGNALS
    // ========================================================

    const lifestyleSignals = [

        "day in my life",
        "daily life",
        "my day",

        "morning routine",
        "evening routine",
        "daily routine",

        "college life",
        "student life",
        "school life",
        "hostel life",
        "work life",

        "life in ",
        "living in ",

        "grwm",
        "get ready with me",

        "weekend in",
        "weekend trip",
        "road trip",

        "travel diary",
        "travel diaries",
        "travel day",

        "food diary",
        "what i eat",
        "what i ate",

        "exploring ",
        "explore with me",

        // Hindi personal/lifestyle signals
        "मेरी जिंदगी",
        "मेरी ज़िंदगी",
        "मेरी दिनचर्या",
        "मेरा दिन",
        "आज का दिन",
        "मेरी यात्रा",
        "मेरा सफर"
    ];


    // ========================================================
    // 3. FIRST-PERSON / CREATOR SIGNALS
    // ========================================================

    const personalSignals = [

        "my ",
        "today i",
        "today we",

        "i went",
        "we went",

        "i visited",
        "we visited",

        "i explored",
        "we explored",

        "i tried",
        "we tried",

        "come with me",
        "join me",

        "our trip",
        "my trip",

        "our day",
        "my life",
        "our journey"
    ];


    // ========================================================
    // 4. WEAK TOPIC SIGNALS
    //
    // IMPORTANT:
    // These do NOT prove that something is a vlog.
    // ========================================================

    const weakLifestyleSignals = [

        "street food",
        "cafe",
        "café",

        "road trip",
        "vacation",
        "holiday",
        "journey",

        "weekend",
        "travel",
        "trip",

        "college",
        "campus",
        "hostel",

        "food",
        "restaurant"
    ];


    // ========================================================
    // 5. PROMOTIONAL / GUIDE / COMMERCIAL SIGNALS
    // ========================================================

    const promotionalSignals = [

        "visit here",
        "visit our",
        "visit us",

        "read more",
        "read our",
        "full guide",
        "our guide",

        "click here",
        "learn more",

        "book now",
        "book here",
        "reserve now",

        "shop now",
        "buy now",
        "order now",

        "available now",
        "download now",

        "best prices",
        "affordable prices",

        "contact us",
        "call us",

        "official website",
        "our website",

        "first timer's guide",
        "first timers guide",

        "tips and tricks",
        "top 10",
        "top 5"
    ];


    // ========================================================
    // 6. COUNT SIGNALS
    // ========================================================

    let strongCount = 0;
    let lifestyleCount = 0;
    let personalCount = 0;
    let weakCount = 0;
    let promotionalCount = 0;


    for (
        const signal
        of strongSignals
    ) {

        if (
            text.includes(signal)
        ) {
            strongCount++;
        }
    }


    for (
        const signal
        of lifestyleSignals
    ) {

        if (
            text.includes(signal)
        ) {
            lifestyleCount++;
        }
    }


    for (
        const signal
        of personalSignals
    ) {

        if (
            text.includes(signal)
        ) {
            personalCount++;
        }
    }


    for (
        const signal
        of weakLifestyleSignals
    ) {

        if (
            text.includes(signal)
        ) {
            weakCount++;
        }
    }


    for (
        const signal
        of promotionalSignals
    ) {

        if (
            text.includes(signal)
        ) {
            promotionalCount++;
        }
    }


    // ========================================================
    // 7. POSITIVE SCORING
    // ========================================================

    if (
        strongCount > 0
    ) {

        score += 45;
    }


    // More than one explicit vlog phrase should not
    // explode the score.
    if (
        strongCount >= 2
    ) {

        score += 10;
    }


    if (
        lifestyleCount > 0
    ) {

        score += 30;
    }


    if (
        lifestyleCount >= 2
    ) {

        score += 10;
    }


    if (
        personalCount > 0
    ) {

        score += 20;
    }


    if (
        personalCount >= 2
    ) {

        score += 5;
    }


    /*
     * Generic topic words receive only a small bonus.
     *
     * "travel" alone must NOT turn an article/promo
     * into a vlog.
     */
    if (
        weakCount > 0
    ) {

        score += Math.min(
            weakCount * 4,
            12
        );
    }


    // ========================================================
    // 8. COMBINATION BONUSES
    // ========================================================

    if (
        lifestyleCount > 0 &&
        personalCount > 0
    ) {

        score += 15;
    }


    if (
        strongCount > 0 &&
        personalCount > 0
    ) {

        score += 10;
    }


    /*
     * Personal creator + lifestyle topic is valuable even
     * when literal word "vlog" is absent.
     *
     * Example:
     *
     * "Come with me exploring Delhi today"
     */
    if (
        personalCount > 0 &&
        weakCount > 0
    ) {

        score += 10;
    }


    // ========================================================
    // 9. PROMOTIONAL PENALTY
    // ========================================================

    if (
        promotionalCount > 0
    ) {

        score -= Math.min(
            25 + (
                promotionalCount - 1
            ) * 10,
            50
        );
    }


    // ========================================================
    // 10. EXTERNAL-LINK / ARTICLE STYLE PENALTY
    // ========================================================

    const hasExternalLink =
        /https?:\/\/|www\./i.test(
            text
        );


    /*
     * A URL by itself is NOT enough to reject a creator.
     *
     * But:
     *
     * URL + no strong vlog evidence + no personal evidence
     *
     * is commonly an article, promotion or external-link post.
     */
    if (
        hasExternalLink &&
        strongCount === 0 &&
        personalCount === 0
    ) {

        score -= 20;
    }


    // ========================================================
    // 11. GENERIC TOPIC SAFETY
    // ========================================================

    /*
     * This is the important part.
     *
     * "travel india"
     * "street food delhi"
     * "restaurant india"
     *
     * alone should NOT become a vlog.
     *
     * They remain below the existing >= 30 gate unless
     * another real vlog/personal/lifestyle signal exists.
     */
    if (
        strongCount === 0 &&
        lifestyleCount === 0 &&
        personalCount === 0
    ) {

        score = Math.min(
            score,
            22
        );
    }


    // ========================================================
    // FINAL
    // ========================================================

    return Math.max(
        0,
        Math.min(
            score,
            100
        )
    );
}

// ============================================================
// BLUESKY COUNTRY SCORE
// ============================================================

function calculateCountryScore(
    post,
    countryCode
) {

    // ========================================================
    // BASIC DATA
    // ========================================================

    const postText =
        normalizeSignalText(
            getPostText(post)
        );


    const authorText =
        normalizeSignalText(
            [
                post?.author?.displayName,
                post?.author?.handle,
                post?.author?.description
            ]
                .filter(Boolean)
                .join(" ")
        );


    const combinedText =
        normalizeSignalText(
            `${postText} ${authorText}`
        );


    const languages =
        Array.isArray(
            post?.record?.langs
        )
            ? post.record.langs
                .map(
                    item =>
                        cleanText(item)
                            .toLowerCase()
                            .split("-")[0]
                )
                .filter(Boolean)
            : [];


    const country =
        cleanText(
            countryCode
        )
            .toUpperCase();


    if (
        !country ||
        country === "GLOBAL"
    ) {
        return 0;
    }


    const config =
        getCountrySignalConfig(
            country
        );


    // ========================================================
    // SIGNAL COUNTERS
    // ========================================================

    let explicitCountryMatches = 0;
    let locationMatches = 0;
    let weakMatches = 0;
    let localLanguageMatches = 0;


    // ========================================================
    // EXPLICIT COUNTRY SIGNAL
    // ========================================================

    for (
        const signal
        of config.country
    ) {

        if (
            containsLocationSignal(
                combinedText,
                signal
            )
        ) {

            explicitCountryMatches++;
        }
    }


    // ========================================================
    // CITY / STATE / REGION SIGNAL
    // ========================================================

    for (
        const signal
        of config.locations
    ) {

        if (
            containsLocationSignal(
                combinedText,
                signal
            )
        ) {

            locationMatches++;
        }
    }


    // ========================================================
    // NATIONALITY / WEAKER SIGNAL
    // ========================================================

    for (
        const signal
        of config.weak
    ) {

        if (
            containsLocationSignal(
                combinedText,
                signal
            )
        ) {

            weakMatches++;
        }
    }


    // ========================================================
    // LOCAL LANGUAGE SIGNAL
    // ========================================================

    for (
        const language
        of languages
    ) {

        if (
            config.languages.includes(
                language
            )
        ) {

            localLanguageMatches++;
        }
    }


    // ========================================================
    // SCORE
    //
    // IMPORTANT:
    // Country name alone is NOT enough for STRONG LOCAL.
    //
    // "India travel in Delhi"        -> strong
    // "Daily life in Mumbai"         -> strong
    // Hindi + India                  -> strong
    // "Indian restaurant Hollywood"  -> should stay weak
    // ========================================================

    let score = 0;


    // Country mention alone = useful, but NOT strong.
    if (
    explicitCountryMatches > 0
) {

    score +=
        COUNTRY_SIGNAL_CONFIG[country]
            ? 30
            : 40;
}


    // Real city/state/region is much stronger evidence.
    if (
        locationMatches > 0
    ) {
        score += 60;
    }


    // Multiple local locations reinforce confidence.
    if (
        locationMatches >= 2
    ) {
        score += 10;
    }


    // Nationality adjective alone is weak.
    if (
        weakMatches > 0
    ) {
        score += 10;
    }


    // Local language alone helps, but cannot prove location.
        if (
        localLanguageMatches > 0
    ) {
        score += 35;
    }



    // ========================================================
    // COMBINATION BONUSES
    // ========================================================

    if (
        explicitCountryMatches > 0 &&
        locationMatches > 0
    ) {

        score += 20;
    }


    if (
        explicitCountryMatches > 0 &&
        localLanguageMatches > 0
    ) {

        score += 20;
    }


    if (
        locationMatches > 0 &&
        localLanguageMatches > 0
    ) {

        score += 20;
    }


    // ========================================================
    // INDIA-SPECIFIC FOREIGN LOCATION CONFLICT
    //
    // This prevents examples like:
    //
    // "Indian restaurant Hollywood"
    // "Indian food in London"
    // "Indian restaurant New York"
    //
    // from being classified as strongly located in India.
    //
    // IMPORTANT:
    // We only apply this when there is NO Indian city/state
    // evidence. Delhi/Mumbai/etc. always wins.
    // ========================================================

    if (
        country === "IN" &&
        locationMatches === 0
    ) {

        const foreignLocationSignals = [

            "hollywood",
            "los angeles",
            "california",
            "new york",
            "nyc",
            "chicago",
            "texas",
            "florida",

            "london",
            "manchester",
            "birmingham",

            "toronto",
            "vancouver",

            "sydney",
            "melbourne",

            "dubai",
            "abu dhabi",

            "singapore",

            "paris",
            "berlin",
            "tokyo",
            "seoul"
        ];


        let foreignLocationFound = false;


        for (
            const signal
            of foreignLocationSignals
        ) {

            if (
                containsLocationSignal(
                    postText,
                    signal
                )
            ) {

                foreignLocationFound = true;
                break;
            }
        }


        if (
            foreignLocationFound
        ) {

            /*
             * Do not make the score negative.
             *
             * Example:
             *
             * "Indian restaurant Hollywood"
             *
             * India + Indian may initially score 40,
             * then foreign-location penalty pushes it
             * below POSSIBLE LOCAL.
             */
            score -= 35;
        }
    }


    // ========================================================
    // GENERIC "INDIA REFERENCE" PHRASES
    //
    // These phrases often talk ABOUT India without showing
    // that the video itself is local Indian content.
    // ========================================================

    if (
        country === "IN" &&
        locationMatches === 0
    ) {

        const referenceOnlySignals = [

            "reminds you of india",
            "taste of india",
            "flavors of india",
            "flavours of india",
            "inspired by india",
            "indian restaurant",
            "indian cuisine"
        ];


        let referenceOnlyFound = false;


        for (
            const signal
            of referenceOnlySignals
        ) {

            if (
                containsLocationSignal(
                    postText,
                    signal
                )
            ) {

                referenceOnlyFound = true;
                break;
            }
        }


        if (
            referenceOnlyFound
        ) {

            score -= 20;
        }
    }


    // ========================================================
    // FINAL SAFETY
    // ========================================================

    return Math.max(
        0,
        Math.min(
            score,
            100
        )
    );
}

const COUNTRY_SIGNAL_CONFIG = {

    IN: {

        country: [
            "india",
            "भारत",
            "hindustan"
        ],

        locations: [
            "delhi",
            "new delhi",
            "mumbai",
            "kolkata",
            "chennai",
            "bangalore",
            "bengaluru",
            "hyderabad",
            "pune",
            "patna",
            "bihar",
            "jaipur",
            "rajasthan",
            "lucknow",
            "uttar pradesh",
            "varanasi",
            "punjab",
            "kerala",
            "kochi",
            "gujarat",
            "ahmedabad",
            "chandigarh",
            "bhopal",
            "indore",
            "surat",
            "ranchi",
            "jharkhand",
            "goa",

            // Strong landmark/location evidence
            "taj mahal",
            "agra"
        ],

        weak: [
            "indian"
        ],

        languages: [
            "hi",
            "bn",
            "ta",
            "te",
            "mr",
            "gu",
            "kn",
            "ml",
            "pa"
        ]
    },


    JP: {

        country: [
            "japan",
            "日本"
        ],

        locations: [
            "tokyo",
            "東京",
            "osaka",
            "大阪",
            "kyoto",
            "京都"
        ],

        weak: [
            "japanese",
            "日本人"
        ],

        languages: [
            "ja"
        ]
    },


    AE: {

        country: [
            "uae",
            "united arab emirates",
            "الإمارات"
        ],

        locations: [
            "dubai",
            "دبي",
            "abu dhabi",
            "أبوظبي",
            "sharjah"
        ],

        weak: [
            "emirati",
            "emirates"
        ],

        languages: []
    },


    KR: {

        country: [
            "south korea",
            "korea",
            "대한민국",
            "한국"
        ],

        locations: [
            "seoul",
            "서울",
            "busan",
            "부산"
        ],

        weak: [
            "korean"
        ],

        languages: [
            "ko"
        ]
    },


    US: {

        country: [
            "united states",
            "usa",
            "u.s.a",
            "america"
        ],

        locations: [
            "new york",
            "los angeles",
            "chicago",
            "san francisco",
            "las vegas",
            "miami",
            "washington dc"
        ],

        weak: [
            "american"
        ],

        /*
         * English alone is NOT useful US evidence.
         */
        languages: []
    },


    GB: {

        country: [
            "united kingdom",
            "uk",
            "u.k."
        ],

        locations: [
            "london",
            "manchester",
            "birmingham",
            "edinburgh",
            "glasgow"
        ],

        weak: [
            "british"
        ],

        languages: []
    },


    DE: {

        country: [
            "germany",
            "deutschland"
        ],

        locations: [
            "berlin",
            "munich",
            "münchen",
            "hamburg",
            "frankfurt",
            "cologne",
            "köln"
        ],

        weak: [
            "german",
            "deutsch"
        ],

        languages: [
            "de"
        ]
    },


    FR: {

        country: [
            "france"
        ],

        locations: [
            "paris",
            "lyon",
            "marseille",
            "nice"
        ],

        weak: [
            "french",
            "français",
            "française"
        ],

        languages: [
            "fr"
        ]
    },


    BR: {

        country: [
            "brazil",
            "brasil"
        ],

        locations: [
            "sao paulo",
            "são paulo",
            "rio de janeiro",
            "brasilia",
            "brasília",
            "salvador"
        ],

        weak: [
            "brazilian",
            "brasileiro",
            "brasileira"
        ],

        languages: [
            "pt"
        ]
    }
};

// ============================================================
// GLOBAL CREATOR LOCATION DATABASE
// Source: GeoNames (CC BY 4.0)
// ============================================================

const GLOBAL_LOCATION_DATABASE_PATH =
    path.join(
        __dirname,
        "global-location-database.json"
    );

let GLOBAL_LOCATION_DATABASE = {};

try {

    if (fs.existsSync(GLOBAL_LOCATION_DATABASE_PATH)) {

        const rawDatabase =
            fs.readFileSync(
                GLOBAL_LOCATION_DATABASE_PATH,
                "utf8"
            );

        const parsedDatabase =
            JSON.parse(rawDatabase);

        if (
            parsedDatabase &&
            typeof parsedDatabase === "object" &&
            !Array.isArray(parsedDatabase)
        ) {
            GLOBAL_LOCATION_DATABASE =
                parsedDatabase;
        }

        console.log(
            `🌍 GLOBAL LOCATION DATABASE READY` +
            ` | countries=${Object.keys(GLOBAL_LOCATION_DATABASE).length}`
        );

    } else {

        console.log(
            "⚠️ GLOBAL LOCATION DATABASE NOT FOUND | Using existing country config"
        );
    }

} catch (error) {

    GLOBAL_LOCATION_DATABASE = {};

    console.error(
        "⚠️ GLOBAL LOCATION DATABASE LOAD FAILED |",
        error?.message || error
    );
}



// ============================================================
// GLOBAL CITY DISCOVERY DATABASE
// Source: cities15000.txt (GeoNames format)
// ============================================================

const CITY_DISCOVERY_DATABASE_PATH =
    path.join(__dirname, "cities15000.txt");

const CITY_DISCOVERY_BY_COUNTRY = new Map();

const CITY_DISCOVERY_FEATURE_PRIORITY = {
    PPLC: 10,
    PPLA: 9,
    PPLA2: 8,
    PPLA3: 7,
    PPLA4: 6,
    PPLA5: 5,
    PPL: 4,
    PPLG: 3,
    PPLS: 2
};

function normalizeCityDiscoveryName(value) {
    return String(value || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function loadCityDiscoveryDatabase() {

    try {

        if (!fs.existsSync(CITY_DISCOVERY_DATABASE_PATH)) {

            console.error(
                "⚠️ CITY DATABASE NOT FOUND | " +
                CITY_DISCOVERY_DATABASE_PATH
            );

            return;
        }

        const raw = fs.readFileSync(
            CITY_DISCOVERY_DATABASE_PATH,
            "utf8"
        );

        const countryMap = new Map();

        let validRows = 0;

        for (const line of raw.split(/\r?\n/)) {

            if (!line.trim()) continue;

            const fields = line.split("\t");

            // GeoNames format requires 19 fields.
            if (fields.length < 19) continue;

            const geonameId = cleanText(fields[0]);
            const cityName = cleanText(fields[2] || fields[1]);
            const latitude = Number(fields[4]);
            const longitude = Number(fields[5]);

            const featureClass = cleanText(fields[6]);
            const featureCode = cleanText(fields[7]);

            const countryCode =
                cleanText(fields[8]).toUpperCase();

            const population =
                Math.max(0, Number(fields[14]) || 0);

            const priority =
                CITY_DISCOVERY_FEATURE_PRIORITY[featureCode];

            if (
                !geonameId ||
                !cityName ||
                !/^[A-Z]{2}$/.test(countryCode) ||
                featureClass !== "P" ||
                priority === undefined ||
                !Number.isFinite(latitude) ||
                !Number.isFinite(longitude)
            ) {
                continue;
            }

            const city = {
                geonameId,
                name: cityName,
                countryCode,
                admin1Code: cleanText(fields[10]),
                population,
                latitude,
                longitude,
                featureCode,
                timezone: cleanText(fields[17])
            };

            if (!countryMap.has(countryCode)) {
                countryMap.set(countryCode, []);
            }

            countryMap.get(countryCode).push(city);

            validRows++;
        }

        let uniqueCityCount = 0;

        for (const [country, cities] of countryMap) {

            // Largest cities and administrative centres first.
            cities.sort((a, b) => {

                if (b.population !== a.population) {
                    return b.population - a.population;
                }

                const priorityDifference =
                    CITY_DISCOVERY_FEATURE_PRIORITY[b.featureCode] -
                    CITY_DISCOVERY_FEATURE_PRIORITY[a.featureCode];

                if (priorityDifference !== 0) {
                    return priorityDifference;
                }

                return a.name.localeCompare(b.name);
            });

            // Avoid searching identical city names repeatedly.
            const uniqueCities = new Map();

            for (const city of cities) {

                const key =
                    normalizeCityDiscoveryName(city.name);

                if (!key || uniqueCities.has(key)) continue;

                uniqueCities.set(key, city);
            }

            const finalCities =
                Array.from(uniqueCities.values());

            CITY_DISCOVERY_BY_COUNTRY.set(
                country,
                finalCities
            );

            uniqueCityCount += finalCities.length;
        }

        console.log(
            "🌍 CITY DISCOVERY DATABASE READY" +
            ` | countries=${CITY_DISCOVERY_BY_COUNTRY.size}` +
            ` | validRows=${validRows}` +
            ` | uniqueCities=${uniqueCityCount}`
        );

    } catch (error) {

        console.error(
            "❌ CITY DATABASE LOAD FAILED |",
            error?.message || error
        );
    }
}


// Load once when backend starts.
loadCityDiscoveryDatabase();


// ============================================================
// GET ROTATING CITY BATCH
// ============================================================

function getCountryCityBatch(
    countryCode,
    offset = 0,
    batchSize = 4
) {

    const country =
        cleanText(countryCode).toUpperCase();

    if (!/^[A-Z]{2}$/.test(country)) {
        return {
            cities: [],
            nextOffset: 0,
            total: 0
        };
    }

    const cities =
        CITY_DISCOVERY_BY_COUNTRY.get(country) || [];

    if (cities.length === 0) {
        return {
            cities: [],
            nextOffset: 0,
            total: 0
        };
    }

    const safeOffset =
        Math.max(0, Math.floor(Number(offset) || 0));

    const safeBatchSize =
        Math.max(1, Math.min(
            12,
            Math.floor(Number(batchSize) || 4)
        ));

    const start =
        safeOffset % cities.length;

    const selected = [];

    for (
        let i = 0;
        i < Math.min(safeBatchSize, cities.length);
        i++
    ) {

        selected.push(
            cities[(start + i) % cities.length]
        );
    }

    return {
        cities: selected,
        nextOffset: (start + selected.length) % cities.length,
        total: cities.length
    };
}

// ============================================================
// DYNAMIC CITY + VLOG TOPIC QUERY GENERATOR
// ============================================================

const CITY_DISCOVERY_QUERY_TOPICS = [
    "day in my life",
    "daily vlog",
    "mini vlog",
    "daily routine",
    "morning routine",
    "weekend vlog",
    "college life",
    "student life",
    "work life",
    "family vlog",
    "food vlog",
    "street food",
    "local food",
    "travel vlog",
    "city life",
    "village life",
    "shopping vlog",
    "local market",
    "what i eat in a day",
    "weekend life"
];
const INDIA_CITY_DISCOVERY_QUERY_TOPICS = [
    "aaj ka vlog",
    "meri daily life",
    "hindi daily vlog",
    "hindi mini vlog",
    "aaj ka mini vlog",
    "meri zindagi vlog",
    "daily routine hindi",
    "college life hindi",
    "student life hindi",
    "gaon ka vlog",
    "village life india",
    "indian family vlog",
    "desi family vlog",
    "ghar ka vlog",
    "indian street food vlog",
    "street food india",
    "khane ka vlog",
    "safar ka vlog",
    "travel vlog india",
    "shopping vlog hindi",
    "bazaar vlog india",
    "festival vlog hindi",
"train journey vlog",
"hostel life hindi",
"office life hindi",
"local bazaar vlog"
];

function getDynamicCityQueries(
    countryCode,
    cityBatch,
    topicsPerCity = 2
) {
    const cities = Array.isArray(cityBatch?.cities)
        ? cityBatch.cities
        : [];

        const topicPool = CITY_DISCOVERY_QUERY_TOPICS;


    const safeTopicCount = Math.max(
    1,
    Math.min(3, Math.floor(Number(topicsPerCity) || 3))
);

    const rotationWindow = Math.floor(
        Date.now() / (6 * 60 * 60 * 1000)
    );

    const queries = [];

    for (const city of cities) {
        const cityName = cleanText(city?.name);

        const cityCountry =
            cleanText(city?.countryCode).toUpperCase() ||
            cleanText(countryCode).toUpperCase();

        const countryName = getCountryDisplayName(cityCountry);

        if (!cityName || !countryName) continue;

        const geonameSeed = Number(city?.geonameId) ||
            cityName.split("").reduce(
                (total, char) => total + char.charCodeAt(0),
                0
            );

        const startIndex =
            (rotationWindow + geonameSeed) %
            topicPool.length;

        // Direct city vlog discovery
    
        queries.push(
            `${cityName} vlog`
        );

        // One rotating high-intent vlog category
        for (let i = 1; i < safeTopicCount; i++) {
            const topic =
                topicPool[
                    (startIndex + i) %
                    topicPool.length
                ];

            queries.push(
                `${topic} ${cityName}`
            );
        }

    }

    return [...new Set(queries)];
}

function getCountryDisplayName(countryCode) {
    const code = cleanText(countryCode).toUpperCase();

    if (!/^[A-Z]{2}$/.test(code) || code === "GLOBAL") {
        return "";
    }

    try {
        const displayNames = new Intl.DisplayNames(
            ["en"],
            { type: "region" }
        );

        const name = displayNames.of(code);

        return (name && name !== code)
            ? name.trim()
            : "";

    } catch (error) {
        return "";
    }
}



const COUNTRY_LOCALE_CACHE = new Map();

function getUniversalCountryProfile(countryCode) {
    const code = cleanText(countryCode).toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) {
        return { code: "", englishName: "", nativeName: "", languages: [] };
    }
    if (COUNTRY_LOCALE_CACHE.has(code)) {
        return COUNTRY_LOCALE_CACHE.get(code);
    }

    const englishName = getCountryDisplayName(code);
    const languages = [];

    try {
        const maximized = new Intl.Locale(`und-${code}`).maximize();
        if (maximized.language && maximized.language !== "und") {
            languages.push(maximized.language.toLowerCase());
        }
    } catch {}

    const existingLangs = COUNTRY_SIGNAL_CONFIG[code]?.languages || [];
    for (const lang of existingLangs) {
        const norm = cleanText(lang).toLowerCase().split("-")[0];
        if (norm && !languages.includes(norm)) languages.push(norm);
    }

    let nativeName = "";
    if (languages.length > 0) {
        try {
            const nativeDisplay = new Intl.DisplayNames([languages[0]], { type: "region" });
            const resolved = cleanText(nativeDisplay.of(code));
            if (resolved && resolved.toUpperCase() !== code) {
                nativeName = resolved;
            }
        } catch {}
    }

    const profile = { code, englishName, nativeName, languages };
    COUNTRY_LOCALE_CACHE.set(code, profile);
    return profile;
}

function getCountryTldSuffixes(countryCode) {
    const code = cleanText(countryCode).toLowerCase();
    if (!/^[a-z]{2}$/.test(code)) return [];
    if (code === "gb") return [".uk", ".gb"];
    return [`.${code}`];
}

function hasMatchingCountryHandleTld(handleOrAcct, countryCode) {
    const clean = cleanText(handleOrAcct)
        .toLowerCase()
        .replace(/^@/, "")
        .split("@")
        .pop();
    if (!clean || !clean.includes(".")) return false;

    const suffixes = getCountryTldSuffixes(countryCode);
    return suffixes.some(suffix => clean.endsWith(suffix));
}

function buildUniversalDiscoveryPlan(countryCode, cityOffset = 0) {
    const profile = getUniversalCountryProfile(countryCode);
    if (!profile.code) {
        return { blueskySearches: [], mastodonTags: [], nextCityOffset: 0 };
    }

    const cityBatch = getCountryCityBatch(profile.code, cityOffset, 4);
    const cities = (cityBatch.cities || [])
        .map(city => cleanText(city?.name))
        .filter(Boolean);

    const primaryLang = profile.languages[0] || "";
    const skipLangFilter = primaryLang === "en";

    const blueskySearches = [
        { q: `${profile.englishName} vlog`, lang: "" },
        ...(profile.nativeName
            ? [{ q: profile.nativeName, lang: skipLangFilter ? "" : primaryLang }]
            : []),
        ...cities.slice(0, 3).map(city => ({
            q: `${city} vlog`,
            lang: ""
        })),
        ...(!skipLangFilter && primaryLang
            ? [{ q: "vlog", lang: primaryLang }]
            : [])
    ];

    const slug = value =>
        cleanText(value)
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]/g, "");

    const countrySlug = slug(profile.englishName);
    const mastodonTags = [
        ...new Set(
            [
                countrySlug,
                countrySlug ? `${countrySlug}vlog` : "",
                ...cities.map(slug)
            ].filter(tag => tag.length >= 3)
        )
    ].slice(0, 6);

    return {
        blueskySearches,
        mastodonTags,
        nextCityOffset: cityBatch.nextOffset
    };
}


const COUNTRY_SIGNAL_CONFIG_CACHE = new Map();

function getCountrySignalConfig(countryCode) {

    const country =
        cleanText(countryCode).toUpperCase();

    if (!/^[A-Z]{2}$/.test(country)) {
        return null;
    }

    if (COUNTRY_SIGNAL_CONFIG_CACHE.has(country)) {
        return COUNTRY_SIGNAL_CONFIG_CACHE.get(country);
    }

    // Existing manually maintained configuration
    const existing =
        COUNTRY_SIGNAL_CONFIG[country] || {};

    // Global GeoNames database entry
    const databaseEntry =
        GLOBAL_LOCATION_DATABASE[country] || {};

    const databaseLocations =
        Array.isArray(databaseEntry)
            ? databaseEntry
            : Array.isArray(databaseEntry.locations)
                ? databaseEntry.locations
                : [];

    const countryName =
        getCountryDisplayName(country);

    const compactName = countryName
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]/g, "");

      const universalProfile = getUniversalCountryProfile(country);

    const mergedConfig = {
        country: [
            ...new Set([
                ...(Array.isArray(existing.country) ? existing.country : []),
                countryName.toLowerCase(),
                compactName,
                universalProfile.nativeName.toLowerCase()
            ].filter(Boolean))
        ],
        locations: [
            ...new Set([
                ...(Array.isArray(existing.locations) ? existing.locations : []),
                ...databaseLocations
            ]
                .map(value => String(value || "").trim())
                .filter(value => value.length >= 3 && value.length <= 40))
        ],
        weak: [
            ...new Set(Array.isArray(existing.weak) ? existing.weak : [])
        ],
    languages: [
            ...new Set([
                ...(Array.isArray(existing.languages) ? existing.languages : []),
                ...universalProfile.languages
            ]
                .map(lang => cleanText(lang).toLowerCase())
                .filter(lang => lang && lang !== "en"))
        ]

    };


    COUNTRY_SIGNAL_CONFIG_CACHE.set(
        country,
        mergedConfig
    );

    return mergedConfig;
}



function escapeRegExp(
    value
) {

    return String(
        value || ""
    )
        .replace(
            /[.*+?^${}()|[\]\\]/g,
            "\\$&"
        );
}

// ============================================================
// LOCATION REGEX CACHE
// ============================================================

const LOCATION_REGEX_CACHE = new Map();

const MAX_LOCATION_REGEX_CACHE = 25000;


function containsLocationSignal(
    text,
    signal
) {

    const normalizedText =
        normalizeSignalText(
            text
        );


    const normalizedSignal =
        normalizeSignalText(
            signal
        );


    if (
        !normalizedText ||
        !normalizedSignal
    ) {
        return false;
    }


    /*
     * Non-Latin scripts:
     * Keep existing direct matching behavior.
     */

    if (
        /[^\x00-\x7F]/.test(
            normalizedSignal
        )
    ) {

        return normalizedText.includes(
            normalizedSignal
        );
    }


    /*
     * Reuse previously compiled regex.
     */

    let pattern =
        LOCATION_REGEX_CACHE.get(
            normalizedSignal
        );


    if (!pattern) {

        const escaped =
            escapeRegExp(
                normalizedSignal
            );


        pattern =
            new RegExp(
                `(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`,
                "i"
            );


        /*
         * Keep cache memory bounded.
         */

        if (
            LOCATION_REGEX_CACHE.size >=
            MAX_LOCATION_REGEX_CACHE
        ) {

            const oldestKey =
                LOCATION_REGEX_CACHE.keys()
                    .next()
                    .value;

            if (oldestKey !== undefined) {

                LOCATION_REGEX_CACHE.delete(
                    oldestKey
                );
            }
        }


        LOCATION_REGEX_CACHE.set(
            normalizedSignal,
            pattern
        );
    }


    return pattern.test(
        normalizedText
    );
}


// ============================================================
// GLOBAL CREATOR PROFILE COUNTRY DETECTION
// ============================================================

function calculateCreatorProfileCountryScore(
    profile,
    countryCode
) {

    const country =
        cleanText(countryCode).toUpperCase();

    if (!/^[A-Z]{2}$/.test(country)) {
        return 0;
    }

    const config =
        getCountrySignalConfig(country);

    if (!config) {
        return 0;
    }

    // --------------------------------------------------
    // 1. EXTRACT EXPLICIT LOCATION FIELDS
    // --------------------------------------------------

    const fields =
        Array.isArray(profile?.fields)
            ? profile.fields
            : [];

    const explicitLocationText =
        fields
            .filter(field =>
                /location|country|city|residence|address|based/i
                    .test(cleanText(field?.name))
            )
            .map(field =>
                stripHtml(field?.value || "")
            )
            .filter(Boolean)
            .join(" ");

    const profileLocation =
        stripHtml(profile?.location || "");

    const explicitText = [
        explicitLocationText,
        profileLocation
    ]
        .filter(Boolean)
        .join(" ");

    // --------------------------------------------------
    // 2. PROFILE BIO
    // --------------------------------------------------

    const bioText =
        typeof profile === "string"
            ? profile
            : [
                profile?.description,
                profile?.note
            ]
                .filter(Boolean)
                .join(" ");

    const normalizedExplicit =
        normalizeSignalText(explicitText);

    const normalizedBio =
        normalizeSignalText(bioText);

    if (
        !normalizedExplicit &&
        !normalizedBio
    ) {
        return 0;
    }

    // --------------------------------------------------
    // 3. MATCH HELPER
    // --------------------------------------------------

    function hasSignal(text, signals) {

        if (!text || !Array.isArray(signals)) {
            return false;
        }

        return signals.some(signal =>
            containsLocationSignal(
                text,
                signal
            )
        );
    }

    const explicitCountry =
        hasSignal(
            normalizedExplicit,
            config.country
        );

    const explicitCity =
        hasSignal(
            normalizedExplicit,
            config.locations
        );

    const bioCountry =
        hasSignal(
            normalizedBio,
            config.country
        );

    const bioCity =
        hasSignal(
            normalizedBio,
            config.locations
        );

    const nationality =
        hasSignal(
            normalizedBio,
            config.weak
        );

    // --------------------------------------------------
    // 4. LOCATION CONTEXT
    // --------------------------------------------------

    const locationContext =
        /\b(based\s+in|living\s+in|live\s+in|located\s+in|residing\s+in|resident\s+of|originally\s+from|born\s+in|currently\s+in|from)\b/i;

    const hasBioLocationContext =
        locationContext.test(normalizedBio);

    // --------------------------------------------------
    // 5. EXPLICIT PROFILE LOCATION
    // --------------------------------------------------

    // A dedicated location/country field is stronger
    // than an ordinary bio mention.

    if (explicitCountry && explicitCity) {
        return 95;
    }

    if (explicitCountry) {
        return 90;
    }

    if (explicitCity) {
        return 75;
    }

    // --------------------------------------------------
    // 6. BIO LOCATION EVIDENCE
    // --------------------------------------------------

    if (
        bioCountry &&
        bioCity &&
        hasBioLocationContext
    ) {
        return 90;
    }

    if (
        bioCountry &&
        hasBioLocationContext
    ) {
        return 80;
    }

    if (
        bioCity &&
        hasBioLocationContext
    ) {
        return 70;
    }

    // Country mentioned without location context.
    if (bioCountry) {
        return 40;
    }

    // Nationality is supporting evidence only.
    if (nationality) {
        return 15;
    }

    // --------------------------------------------------
    // 7. FLAG = VERY WEAK SUPPORT ONLY
    // --------------------------------------------------

    const countryFlag =
        [...country]
            .map(char =>
                String.fromCodePoint(
                    127397 + char.charCodeAt(0)
                )
            )
            .join("");

    if (
        typeof bioText === "string" &&
        bioText.includes(countryFlag)
    ) {
        return 10;
    }

    return 0;
}


// ============================================================
// BLUESKY ENGAGEMENT
// ============================================================

function calculateEngagement(post) {

    const likes =
        safeNumber(
            post?.likeCount
        );

    const reposts =
        safeNumber(
            post?.repostCount
        );

    const replies =
        safeNumber(
            post?.replyCount
        );

    const quotes =
        safeNumber(
            post?.quoteCount
        );

    return (
        likes +
        (reposts * 2.5) +
        (replies * 1.5) +
        (quotes * 2)
    );
}


// ============================================================
// ORIGINAL BLUESKY POST URL
// ============================================================

function createOriginalPostUrl(post) {

    const handle =
        cleanText(
            post?.author?.handle
        );

    const uri =
        cleanText(
            post?.uri
        );

    if (
        !handle ||
        !uri
    ) {
        return null;
    }

    const parts =
        uri.split("/");

    const rkey =
        parts[
            parts.length - 1
        ];

    if (!rkey) {
        return null;
    }

    return (
        "https://bsky.app/profile/" +
        `${encodeURIComponent(handle)}/post/` +
        encodeURIComponent(rkey)
    );
}


// ============================================================
// CONVERT BLUESKY POST
// ============================================================

function convertPost(
    post,
    video,
    countryCode,
    matchedQuery
) {

    const author =
        post?.author || {};

    const vlogScore =
        calculateVlogScore(post);

    const countryScore =
        calculateCountryScore(
            post,
            countryCode
        );

    const engagementScore =
        calculateEngagement(post);

const savedCreatorCountry =
    cleanText(
        post?._vloggerSavedCreatorCountry
    ).toUpperCase();

const savedCreatorConfidence =
    safeNumber(
        post?._vloggerSavedCreatorCountryConfidence
    );

const hasVerifiedSavedCreatorCountry =
    savedCreatorCountry ===
        cleanText(countryCode).toUpperCase() &&
    savedCreatorConfidence >= 70;

const normalizedTargetCountry =
    cleanText(countryCode).toUpperCase();

const hasHandleTldMatch =
    /^[A-Z]{2}$/.test(normalizedTargetCountry) &&
    hasMatchingCountryHandleTld(
        author?.handle,
        normalizedTargetCountry
    );

    
    const languages =
        Array.isArray(
            post?.record?.langs
        )
            ? post.record.langs
            : [];

    return {

        id:
            cleanText(
                post?.uri
            ),

        provider:
            "bluesky",
        
        videoUrl:
            video.playlist,

        thumbnailUrl:
            video.thumbnail,

        // ----------------------------------------------------
        // CONTENT
        // ----------------------------------------------------

        caption:
            getPostText(post),

        language:
            languages.length > 0
                ? languages[0]
                : null,

        // ----------------------------------------------------
        // CREATOR
        // ----------------------------------------------------

        creatorId:
            cleanText(
                author?.did
            ),

        creatorName:
            cleanText(
                author?.displayName
            ) ||
            cleanText(
                author?.handle
            ) ||
            "Bluesky Creator",

        creatorHandle:
            cleanText(
                author?.handle
            ),

        creatorAvatar:
            cleanText(
                author?.avatar
            ) ||
            null,
                creatorCountry:
            hasVerifiedSavedCreatorCountry || hasHandleTldMatch
                ? normalizedTargetCountry
                : "UNKNOWN",

        creatorCountryConfidence:
            hasVerifiedSavedCreatorCountry
                ? Math.max(savedCreatorConfidence, hasHandleTldMatch ? 85 : 0)
                : (hasHandleTldMatch ? 85 : 0),


        // ----------------------------------------------------
        // ORIGINAL SOURCE
        // ----------------------------------------------------

        originalPostUrl:
            createOriginalPostUrl(
                post
            ),

        // ----------------------------------------------------
        // RANKING
        // ----------------------------------------------------

        countryCode:
            cleanText(
                countryCode
            ).toUpperCase(),

        countryScore,

        vlogScore,

        engagementScore,

        // ----------------------------------------------------
        // RAW ENGAGEMENT
        // ----------------------------------------------------

        likes:
            safeNumber(
                post?.likeCount
            ),

        comments:
            safeNumber(
                post?.replyCount
            ),

        shares:
            safeNumber(
                post?.repostCount
            ),

        quotes:
            safeNumber(
                post?.quoteCount
            ),

        // ----------------------------------------------------
        // DEBUG
        // ----------------------------------------------------

        matchedQuery,

        indexedAt:
            post?.indexedAt ||
            null
    };
}


// ============================================================
// PART 1 END
// PART 2 MUST BE PASTED DIRECTLY BELOW THIS LINE
// ============================================================


// ============================================================
// FETCH BLUESKY VLOGS
// ============================================================

async function fetchBlueskyVlogs(
    countryCode,
    requestedLimit,
    encodedCursor = null,
    cityBatch = null,
    includeSavedCreators = false
) {

//     const baseQueries =
//     getCountryQueries(countryCode);


// // ========================================================
// // DECODE PAGINATION STATE
// // ========================================================

// const decodedState =
//     decodeBlueskyCursor(encodedCursor);

    let decodedState =
    decodeBlueskyCursor(encodedCursor);

if (
    encodedCursor &&
    Number(decodedState.queryVersion) !== 4
) {

    console.log(
        "🔄 BLUESKY QUERY VERSION RESET"
    );

    encodedCursor = null;
    decodedState = {};
}

const baseQueries =
    encodedCursor &&
    Array.isArray(decodedState.baseQueries)
        ? decodedState.baseQueries
        : getCountryQueries(countryCode);


// ========================================================
// CITY SEARCH QUERIES
// ========================================================

// ========================================================
// DYNAMIC CITY SEARCH QUERIES
// ========================================================

const cityQueries =
    encodedCursor &&
    Array.isArray(decodedState.cityQueries)

        ? decodedState.cityQueries

        : getDynamicCityQueries(
    countryCode,
    cityBatch,
    1
);


const cityNextOffset =
    encodedCursor
        ? Math.max(
            0,
            Math.floor(
                Number(
                    decodedState.cityNextOffset ??
                    cityBatch?.nextOffset
                ) || 0
            )
        )
        : Math.max(
            0,
            Math.floor(
                Number(cityBatch?.nextOffset) || 0
            )
        );


const queries = [
    ...new Set([
        ...baseQueries,
        ...cityQueries
    ])
];

    console.log(
    `🔎 BLUESKY QUERY COVERAGE` +
    ` | country=${countryCode}` +
    ` | base=${baseQueries.length}` +
    ` | city=${cityQueries.length}` +
    ` | total=${queries.length}`
);
    

console.log(
    `🏙️ BLUESKY CITY SEARCH` +
    ` | country=${countryCode}` +
    ` | cities=${cityQueries.length}` +
    ` | nextOffset=${cityNextOffset}`
);


    // ========================================================
    // DECODE OUR OWN PAGINATION STATE
    // ========================================================


    const untilMap =
        decodedState &&
        typeof decodedState === "object" &&
        !Array.isArray(decodedState) &&
        decodedState.untils &&
        typeof decodedState.untils === "object" &&
        !Array.isArray(decodedState.untils)
            ? decodedState.untils
            : {};

// ========================================================
// PATCH 1 — TRACK EXHAUSTED BLUESKY QUERIES
// ========================================================

const exhaustedQueries = new Set(
    Array.isArray(decodedState.exhaustedQueries)
        ? decodedState.exhaustedQueries
            .map(query => cleanText(query))
            .filter(Boolean)
        : []
);


// Legacy cursor migration:
// Old cursors did not store exhausted queries.
// Their city queries without an active until were
// already searched in the previous cycle.

if (
    encodedCursor &&
    !Array.isArray(decodedState.exhaustedQueries)
) {

    for (const query of cityQueries) {

        if (
            !Object.prototype.hasOwnProperty.call(
                untilMap,
                query
            )
        ) {
            exhaustedQueries.add(query);
        }
    }
}
    

    const previouslyReturned =
        new Set(
            decodedState &&
            typeof decodedState === "object" &&
            !Array.isArray(decodedState) &&
            Array.isArray(decodedState.seen)
                ? decodedState.seen
                    .map(
                        id =>
                            cleanText(id)
                    )
                    .filter(Boolean)
                : []
        );


    /*
     * First page:
     *
     * Sab queries active hain.
     *
     * Later pages:
     *
     * Sirf woh queries active rahengi jinke
     * paas previous page se nextUntil hai.
     */

    const firstPage =
        !encodedCursor;


    const nextUntilMap = {};


    console.log(
        `🦋 BLUESKY TIME PAGINATION` +
        ` | country=${countryCode}` +
        ` | page=${firstPage ? "FIRST" : "CONTINUE"}` +
        ` | activeUntil=${Object.keys(untilMap).length}` +
        ` | previouslyReturned=${previouslyReturned.size}`
    );


    const unique =
        new Map();
const creatorSeeds =
    new Map();

    const debug = {

        searchesAttempted: 0,

        searchesSuccessful: 0,

        postsReceived: 0,

        duplicates: 0,

        noVideo: 0,

        videosFound: 0,

        blocked: 0,
junkBlocked: 0,
        vlogRejected: 0,

        vlogPassed: 0
    };


    // ========================================================
    // SEARCH COUNTRY QUERIES
    // ========================================================

    for (
        const query
        of queries
    ) {

        /*
         * Later page par agar query exhausted thi,
         * usko dobara latest se start nahi karna.
         */

        const isNewCityQuery =
    cityQueries.includes(query) &&
    !Object.prototype.hasOwnProperty.call(
        untilMap,
        query
    ) &&
    !exhaustedQueries.has(query);

if (
    !firstPage &&
    !Object.prototype.hasOwnProperty.call(
        untilMap,
        query
    ) &&
    !isNewCityQuery
) {

    console.log(
        `⏭️ BLUESKY QUERY EXHAUSTED` +
        ` | query=${query}`
    );

    continue;
}

if (isNewCityQuery) {

    console.log(
        `🏙️ BLUESKY NEW CITY QUERY` +
        ` | query=${query}` +
        ` | startingFrom=LATEST`
    );
}


        debug.searchesAttempted++;


        const queryUntil =
    firstPage || isNewCityQuery
        ? null
        : untilMap[query];


        const universalProfile = getUniversalCountryProfile(countryCode);
        const primaryLang = universalProfile.languages[0] || "";
        const isNativeOrGenericQuery =
            primaryLang &&
            primaryLang !== "en" &&
            (
                query.toLowerCase() === "vlog" ||
                (
                    universalProfile.nativeName &&
                    query.toLowerCase().includes(
                        universalProfile.nativeName.toLowerCase()
                    )
                )
            );

        const search =
            await searchPosts(
                query,
                queryUntil,
                isNativeOrGenericQuery ? primaryLang : ""
            );



        // ====================================================
        // SUCCESS
        // ====================================================

// ====================================================
// PATCH 2 — SAVED BLUESKY CREATOR POSTS
// ====================================================

if (
    includeSavedCreators &&
    queries.indexOf(query) === 0
) {

    const creatorPosts =
        await fetchSavedBlueskyCreatorPosts(
            countryCode
        );

    if (
        creatorPosts.length > 0
    ) {

        search.posts = [
            ...search.posts,
            ...creatorPosts
        ];
    }

    console.log(
        `🦋 BLUESKY CREATOR POSTS ADDED` +
        ` | country=${countryCode}` +
        ` | count=${creatorPosts.length}`
    );
}
        
        if (
            search.status === 200
        ) {

            debug.searchesSuccessful++;
        }


        debug.postsReceived +=
            search.posts.length;


        /*
         * Successful search + older results available:
         * save our own timestamp boundary.
         */

       // ========================================================
// PATCH 1 — SAVE QUERY PAGINATION STATUS

// ========================================================
// PATCH 1 — SAVE QUERY PAGINATION STATUS
// ========================================================

if (search.status === 200) {

    if (
        search.hasMore &&
        search.nextUntil
    ) {

        nextUntilMap[query] =
            search.nextUntil;

        exhaustedQueries.delete(query);

    } else {

        // Search completed. Do not repeat this query
        // during the same pagination cycle.

        exhaustedQueries.add(query);
    }

} else if (cityQueries.includes(query)) {

    // Failed city query must remain pending.
    // Retry it in the next pagination request.

    nextUntilMap[query] = null;

    exhaustedQueries.delete(query);
}



        // ====================================================
        // POSTS
        // ====================================================

        for (
    const post
    of search.posts
) {

    // ====================================================
    // BLOCK SPECIFIC BLUESKY CREATOR BEFORE PROCESSING
    // ====================================================

    if (
        isBlockedCreatorIdentity(
            post?.author?.did,
            post?.author?.handle,
            post?.author?.displayName
        )
    ) {

        debug.blocked++;

        console.log(
            `🚫 BLUESKY CREATOR BLOCKED` +
            ` | did=${post?.author?.did || "unknown"}` +
            ` | handle=${post?.author?.handle || "unknown"}` +
            ` | name=${post?.author?.displayName || "unknown"}` +
            ` | post=${post?.uri || "unknown"}`
        );

        continue;
    }

    const id =
        cleanText(
            post?.uri
        );


            if (!id) {
                continue;
            }


            // ------------------------------------------------
            // PREVIOUS PAGE DUPLICATE
            // ------------------------------------------------

            if (
                previouslyReturned.has(id)
            ) {

                debug.duplicates++;

                console.log(
                    `♻️ BLUESKY OLD PAGE SKIP` +
                    ` | id=${id}` +
                    ` | query=${query}`
                );

                continue;
            }


            // ------------------------------------------------
            // SAME REQUEST DUPLICATE
            // ------------------------------------------------

            if (
               creatorSeeds.has(id)
            ) {

                debug.duplicates++;

                continue;
            }


            // ------------------------------------------------
            // VIDEO
            // ------------------------------------------------

            const video =
                extractVideo(
                    post
                );


            if (!video) {

                debug.noVideo++;

                continue;
            }


            debug.videosFound++;


            // ------------------------------------------------
            // TEXT
            // ------------------------------------------------

            const text =
                getPostText(
                    post
                );


// ------------------------------------------------
// HARD BLOCK
// ------------------------------------------------

if (
    containsBlockedContent(
        text
    )
) {

    debug.blocked++;

    continue;
}


// ------------------------------------------------
// BLUESKY JUNK / BOT / REPOST BLOCK
// ------------------------------------------------

if (
    containsBlueskyJunk(
        post
    )
) {

    debug.junkBlocked++;


    console.log(
        `🤖 BLUESKY JUNK BLOCK` +
        ` | creator=${cleanText(
            post?.author?.displayName
        ) || cleanText(
            post?.author?.handle
        ) || "unknown"}` +
        ` | text=${text.substring(0, 220)}`
    );


    continue;
}


// ------------------------------------------------
// VLOG SCORE
// ------------------------------------------------

// ------------------------------------------------
// VLOG SCORE
// ------------------------------------------------

const vlogScore =
    calculateVlogScore(
        post
    );


// ------------------------------------------------
// CONVERT SAFE VIDEO POST
// ------------------------------------------------

const candidate =
    convertPost(
        post,
        video,
        countryCode,
        query
    );


// ------------------------------------------------
// CREATOR SEED
// ------------------------------------------------

// Profile verification ke liye creator ko save karo,
// even when this particular video has a low vlog score.
creatorSeeds.set(
    id,
    candidate
);


// ------------------------------------------------
// QUALITY GATE — KEEP EXISTING THRESHOLD
// ------------------------------------------------

if (vlogScore < 16 && safeNumber(candidate?.countryScore) < 55) {


    debug.vlogRejected++;

    continue;
}

debug.vlogPassed++;


// ------------------------------------------------
// ONLY QUALITY-PASSED VIDEOS ENTER THE FEED
// ------------------------------------------------

unique.set(
    id,
    candidate
);
        }


        // ====================================================
        // ENOUGH CANDIDATES
        // ====================================================



        await sleep(100);
    }

    console.log(
    `🦋 BLUESKY FILTER DIAGNOSTICS` +
    ` | country=${countryCode}` +
    ` | searches=${debug.searchesAttempted}` +
    ` | successful=${debug.searchesSuccessful}` +
    ` | posts=${debug.postsReceived}` +
    ` | duplicates=${debug.duplicates}` +
    ` | noVideo=${debug.noVideo}` +
    ` | videosFound=${debug.videosFound}` +
    ` | blocked=${debug.blocked}` +
    ` | junkBlocked=${debug.junkBlocked}` +
    ` | vlogRejected=${debug.vlogRejected}` +
    ` | vlogPassed=${debug.vlogPassed}` +
    ` | candidates=${unique.size}`
);
    

    // ========================================================
// ENRICH TOP BLUESKY CREATORS WITH PROFILE METADATA
// ========================================================

const isCountryRequest =
    cleanText(countryCode)
        .toUpperCase() !== "GLOBAL";

if (isCountryRequest) {

    const creatorCandidates =
    Array.from(creatorSeeds.values())
        .sort((a, b) => {

            if (b.countryScore !== a.countryScore) {
                return b.countryScore - a.countryScore;
            }

            if (b.vlogScore !== a.vlogScore) {
                return b.vlogScore - a.vlogScore;
            }

            return b.engagementScore - a.engagementScore;
        });

    const creatorIds =
        [
            ...new Set(
                creatorCandidates
                    .map(item =>
                        cleanText(item?.creatorId)
                    )
                    .filter(Boolean)
            )
        ]
        .slice(0, 60);

    let profilesFetched = 0;
    let profilesWithBio = 0;
    let profilesWithCountrySignal = 0;


const profileResults = [];

for (
    let i = 0;
    i < creatorIds.length;
    i += 10
) {

    const batch =
        creatorIds.slice(i, i + 10);

    const batchResults =
        await Promise.all(
            batch.map(async did => {

                const profile =
                    await fetchBlueskyCreatorProfile(did);

                if (!profile) return null;

                profilesFetched++;

                if (profile.description) {
                    profilesWithBio++;
                }

                const profileCountryScore =
                    calculateCreatorProfileCountryScore(
                        profile,
                        countryCode
                    );

                if (profileCountryScore >= 35) {
                    profilesWithCountrySignal++;
                }

                return {
                    did,
                    profile,
                    profileCountryScore
                };
            })
        );

    profileResults.push(...batchResults);

    if (i + 10 < creatorIds.length) {
        await sleep(150);
    }
}


    const profileMap = new Map();

    for (const result of profileResults) {

        if (!result) continue;

        profileMap.set(
            result.did,
            result
        );
    }

    
    for (const item of creatorCandidates) {

        const did =
            cleanText(item?.creatorId);

        const result =
            profileMap.get(did);

        // Preserve previously verified saved creator country.
const savedCreatorCountry =
    cleanText(item?.creatorCountry).toUpperCase();

const savedCreatorConfidence =
    safeNumber(item?.creatorCountryConfidence);

const hasVerifiedSavedCreatorCountry =
    savedCreatorCountry ===
        cleanText(countryCode).toUpperCase() &&
    savedCreatorConfidence >= 70;

item.creatorCountry =
    hasVerifiedSavedCreatorCountry
        ? savedCreatorCountry
        : "UNKNOWN";

item.creatorCountryConfidence =
    hasVerifiedSavedCreatorCountry
        ? savedCreatorConfidence
        : 0;

if (!result) continue;

        item.creatorProfileDescription =
            result.profile.description;

        item.creatorProfileCountryScore =
            result.profileCountryScore;

        const creatorScore =
    safeNumber(result.profileCountryScore);

// Strong profile evidence can upgrade saved evidence.
if (creatorScore >= 70) {

    item.creatorCountryConfidence =
        Math.max(
            savedCreatorConfidence,
            creatorScore
        );

    item.creatorCountry =
        cleanText(countryCode).toUpperCase();
}

        // IMPORTANT:
        // Do not merge creator country evidence
        // into the existing post countryScore.
    }


    console.log(
        `🌍 BLUESKY CREATOR METADATA` +
        ` | country=${countryCode}` +
        ` | creatorsChecked=${creatorIds.length}` +
        ` | profilesFetched=${profilesFetched}` +
        ` | profilesWithBio=${profilesWithBio}` +
        ` | countrySignals=${profilesWithCountrySignal}`
    );
}
    

    // ========================================================
    // RANK
    // ========================================================

    const ranked =
        Array.from(
            unique.values()
        )
            .sort(
                (a, b) => {

                    // 1. VLOG QUALITY

                    if (
                        b.vlogScore !==
                        a.vlogScore
                    ) {

                        return (
                            b.vlogScore -
                            a.vlogScore
                        );
                    }


                    // 2. COUNTRY

                    if (
                        b.countryScore !==
                        a.countryScore
                    ) {

                        return (
                            b.countryScore -
                            a.countryScore
                        );
                    }


                    // 3. ENGAGEMENT

                    return (
                        b.engagementScore -
                        a.engagementScore
                    );
                }
            );


    // ========================================================
    // COUNTRY TIERS
    // ========================================================

    // ========================================================
// COUNTRY TIERS — POST + VERIFIED CREATOR SIGNAL
// ========================================================


const hasVerifiedCreatorCountry = item =>
    cleanText(
        item?.creatorCountry
    ).toUpperCase() ===
        cleanText(countryCode).toUpperCase() &&
    safeNumber(
        item?.creatorCountryConfidence
    ) >= 55;


const strongCountry =
    ranked.filter(
        item =>
            hasVerifiedCreatorCountry(item) ||
            item.countryScore >= 60
    );


const possibleCountry =
    ranked.filter(
        item =>
            !hasVerifiedCreatorCountry(item) &&
            item.countryScore >= 30 &&
            item.countryScore < 60
    );


const weakCountry =
    ranked.filter(
        item =>
            !hasVerifiedCreatorCountry(item) &&
            item.countryScore < 30
    );


    // ========================================================
    // FINAL
    // ========================================================


const isGlobalRequest =
    cleanText(countryCode)
        .toUpperCase() === "GLOBAL";


const rankedByCountry =
    isGlobalRequest
        ? ranked
        : [
            ...strongCountry,
            ...possibleCountry
        ];


console.log(
    `🌍 BLUESKY COUNTRY GATE` +
    ` | country=${countryCode}` +
    ` | strong=${strongCountry.length}` +
    ` | possible=${possibleCountry.length}` +
    ` | weak=${weakCountry.length}` +
    ` | eligible=${rankedByCountry.length}` +
    ` | weakAllowed=${isGlobalRequest}`
);

const final =
    diversifyByCreator(
        rankedByCountry,
        requestedLimit,

        item =>
            item?.creatorId ||
            item?.authorDid ||
            item?.creatorName ||
            ""
    );

    const finalCreatorCount =
    new Set(
        final
            .map(
                item =>
                    cleanText(
                        item?.creatorId ||
                        item?.authorDid ||
                        item?.creatorName
                    )
                        .toLowerCase()
            )
            .filter(Boolean)
    ).size;


console.log(
    `🦋 BLUESKY DIVERSITY` +
    ` | candidates=${rankedByCountry.length}` +
    ` | returned=${final.length}` +
    ` | creators=${finalCreatorCount}`
);

    // ========================================================
    // REMEMBER RETURNED IDs
    // ========================================================

    const returnedIds =
        final
            .map(
                item =>
                    cleanText(
                        item?.id
                    )
            )
            .filter(Boolean);


    const seenForNextPage =
        [
            ...previouslyReturned,
            ...returnedIds
        ]
            .filter(
                (
                    id,
                    index,
                    array
                ) =>
                    array.indexOf(id) ===
                    index
            )
            .slice(-150);


    // ========================================================
    // HAS MORE
    // ========================================================

    const hasMore =
        Object.keys(
            nextUntilMap
        ).length > 0;


    // ========================================================
    // OUR OWN CURSOR
    // ========================================================

    const nextCursor =
    hasMore
        ? encodeBlueskyCursor({

            untils:
                nextUntilMap,

            seen:
                seenForNextPage,
            exhaustedQueries:
    Array.from(exhaustedQueries).slice(-100),

            cityQueries:
                cityQueries,

            cityNextOffset:
                cityNextOffset,

            queryVersion: 4,

baseQueries: baseQueries,
        })
        : null;


    console.log(
        `🦋 BLUESKY TIME PAGINATION DONE` +
        ` | returned=${final.length}` +
        ` | remembered=${seenForNextPage.length}` +
        ` | hasMore=${hasMore}` +
        ` | activeQueries=${Object.keys(nextUntilMap).length}`
    );


    return {

    debug,

    tiers: {

        strongCountry:
            strongCountry.length,

        possibleCountry:
            possibleCountry.length,

        weakCountry:
            weakCountry.length
    },

    videos:
        final,
        creatorSeeds: Array.from(creatorSeeds.values()),

    nextCursor,

    nextCityOffset:
        cityNextOffset,

    hasMore
};
}


// ============================================================
// MASTODON HELPERS
// ============================================================

function stripHtml(
    value = ""
) {

    return String(value)
        .replace(
            /<br\s*\/?>/gi,
            " "
        )
        .replace(
            /<\/p>/gi,
            " "
        )
        .replace(
            /<[^>]*>/g,
            " "
        )
        .replace(
            /&nbsp;/gi,
            " "
        )
        .replace(
            /&amp;/gi,
            "&"
        )
        .replace(
            /&lt;/gi,
            "<"
        )
        .replace(
            /&gt;/gi,
            ">"
        )
        .replace(
            /&quot;/gi,
            "\""
        )
        .replace(
            /&#39;/gi,
            "'"
        )
        .replace(
            /\s+/g,
            " "
        )
        .trim();
}


function normalizeMastodonLanguage(
    language
) {

    if (!language) {
        return null;
    }

    return (
        String(language)
            .trim()
            .toLowerCase()
            .split("-")[0] ||
        null
    );
}


// ============================================================
// MASTODON COUNTRY WORDS
// ============================================================

function mastodonCountryWords(
    countryCode
) {

    const config =
        getCountrySignalConfig(
            countryCode
        );


    return {

        strong: [
            ...config.country,
            ...config.locations
        ],

        weak: [
            ...config.weak
        ],

        languages: [
            ...config.languages
        ]
    };
}


// ============================================================
// NORMALIZE TEXT FOR SIGNAL MATCHING
// ============================================================

function normalizeSignalText(
    value
) {

    return String(
        value || ""
    )
        .toLowerCase()
        .replace(
            /https?:\/\/\S+/gi,
            " "
        )
        .replace(
            /www\.\S+/gi,
            " "
        )
        .replace(
            /[_#|]+/g,
            " "
        )
        .replace(
            /\s+/g,
            " "
        )
        .trim();
}


// ============================================================
// COUNT SIGNALS
// ============================================================

function countSignals(
    text,
    signals
) {

    let count = 0;

    for (
        const signal
        of signals
    ) {

        if (
            text.includes(signal)
        ) {
            count++;
        }
    }

    return count;
}


// ============================================================
// MASTODON COUNTRY SCORE
// ============================================================

function calculateMastodonCountryScore(
    countryCode,
    text,
    language,
    tags = []
) {

    const country =
        cleanText(
            countryCode ||
            "GLOBAL"
        )
            .toUpperCase();


    if (
        !country ||
        country === "GLOBAL"
    ) {
        return 0;
    }


    const config =
        getCountrySignalConfig(
            country
        );


    const safeTags =
        Array.isArray(tags)
            ? tags
            : [];


    const combined =
        normalizeSignalText(
            [
                text,
                safeTags.join(" ")
            ]
                .filter(Boolean)
                .join(" ")
        );


    let score = 0;


    // ========================================================
    // EXPLICIT COUNTRY
    // ========================================================

    for (
        const signal
        of config.country
    ) {

        if (
            containsLocationSignal(
                combined,
                signal
            )
        ) {

            score +=
    COUNTRY_SIGNAL_CONFIG[country]
        ? 70
        : 40;
        }
    }


    // ========================================================
    // CITY / REGION
    // ========================================================

    for (
        const signal
        of config.locations
    ) {

        if (
            containsLocationSignal(
                combined,
                signal
            )
        ) {

            score += 55;
        }
    }


    // ========================================================
    // NATIONALITY / WEAK SIGNAL
    // ========================================================

    for (
        const signal
        of config.weak
    ) {

        if (
            containsLocationSignal(
                combined,
                signal
            )
        ) {

            score += 25;
        }
    }


    // ========================================================
    // LANGUAGE SUPPORT
    // ========================================================

    const lang =
        normalizeMastodonLanguage(
            language
        );


        if (
        lang &&
        config.languages.includes(
            lang
        )
    ) {

        score += 35;
    }



    // ========================================================
    // EXPLICIT HASHTAG BONUS
    // ========================================================

    const normalizedTags =
        safeTags
            .map(
                tag =>
                    String(
                        tag || ""
                    )
                        .toLowerCase()
                        .replace(
                            /^#/,
                            ""
                        )
                        .replace(
                            /[_\-\s]+/g,
                            ""
                        )
                        .trim()
            )
            .filter(Boolean);


    const strongHashtagSignals =
        [
            ...config.country,
            ...config.locations
        ];


    for (
        const signal
        of strongHashtagSignals
    ) {

        const normalizedSignal =
            String(
                signal || ""
            )
                .toLowerCase()
                .replace(
                    /[_\-\s#]+/g,
                    ""
                )
                .trim();


        if (
            normalizedSignal &&
            normalizedTags.includes(
                normalizedSignal
            )
        ) {

            score += 15;
        }
    }


    return Math.min(
        score,
        100
    );
}


// ============================================================
// MASTODON COMMERCIAL / PROMOTIONAL DETECTION
// ============================================================

function getMastodonCommercialScore(text = "") {

    const value = String(text || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim();

    if (!value) {
        return 0;
    }

    let score = 0;

    // ====================================================
    // VERY STRONG COMMERCIAL INTENT
    // ====================================================

    const veryStrongSignals = [

        "book now",
        "book today",
        "book your",

        "booking now",

        "contact us",
        "contact now",
        "contact our team",

        "call us",
        "call now",

        "whatsapp us",
        "whatsapp now",

        "dm us",
        "dm for",

        "limited offer",
        "special offer",

        "get a quote",
        "request a quote",

        "buy now",
        "order now",
        "shop now",

        "available for booking",
        "reserve now",

        "request a demo",
        "book a demo",

        "get started today",

        "free consultation"
    ];

    for (const signal of veryStrongSignals) {

        if (value.includes(signal)) {
            score += 3;
        }
    }

    // ====================================================
    // BUSINESS / SERVICE SIGNALS
    // ====================================================

    const businessSignals = [

        "car rental",
        "rent a car",
        "chauffeur",

        "airport transfer",

        "taxi service",
        "cab service",

        "tour package",
        "tour packages",

        "travel package",
        "travel packages",

        "holiday package",
        "holiday packages",

        "visa assistance",
        "visa service",

        "travel agency",
        "travel company",

        "corporate travel",

        "our services",
        "our service",

        "our customers",
        "our clients",

        "customer service",

        "delivery service",

        "our company",
        "our business",
        "our team",
        "our office",
        "our employees",

        "our product",
        "our products",
        "our brand",

        "our solution",
        "our solutions",

        "our platform",

        "visit our website",

        "sign up",

        "download now"
    ];

    for (const signal of businessSignals) {

        if (value.includes(signal)) {
            score += 2;
        }
    }

    // ====================================================
    // CONTACT / SALES INFORMATION
    // ====================================================

    const contactSignals = [

        "contact:",
        "contact -",

        "phone:",
        "phone -",

        "call:",
        "call -",

        "whatsapp:",
        "whatsapp -",

        "email:",
        "email -"
    ];

    for (const signal of contactSignals) {

        if (value.includes(signal)) {
            score += 2;
        }
    }

    // Email address
    if (
        /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(value)
    ) {
        score += 2;
    }

    // Phone / WhatsApp-like number
    if (
        /(?:\+?\d[\d\s().-]{7,}\d)/.test(value)
    ) {
        score += 2;
    }

    // Website link is only weak evidence.
    // A genuine creator may also have a link.
    if (
        /https?:\/\/|www\./i.test(value)
    ) {
        score += 1;
    }

    return score;
}


// ============================================================
// MASTODON HARD NON-VLOG DETECTION
// ============================================================

function containsMastodonHardBlock(text = "") {

    const value = String(text || "")
        .toLowerCase()
        .replace(/[_#-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    if (!value) {
        return false;
    }

    const hardBlocks = [

        // ====================================================
        // GAMING
        // ====================================================

        "gameplay",
        "gaming stream",
        "gaming highlights",
        "walkthrough",
        "playthrough",
        "speedrun",
        "let's play",
        "lets play",

        // ====================================================
        // TUTORIAL / EDUCATIONAL INSTRUCTION
        // ====================================================

       "tutorial video",
"step by step tutorial",
"how to guide",
"online course",
"course lesson",
"coding tutorial",
"programming tutorial",
"full lecture",

        // ====================================================
        // REVIEWS / UNBOXING
        // ====================================================

        "product review",
        "tech review",
        "phone review",
        "car review",
        "food review",
        "restaurant review",
        "unboxing",
        "hands on review",

        // ====================================================
        // NEWS / POLITICS
        // ====================================================

        "breaking news",
        "news update",
        "news report",
        "daily news",
        "political news",
        "politics",
        "political",
        "election coverage",
        "journalism",

        // ====================================================
        // PODCAST / INTERVIEW
        // ====================================================

        "full podcast",
        "podcast episode",
        "podcast clip",
        "full interview",

        // ====================================================
        // MOVIE / TV / ENTERTAINMENT CLIPS
        // ====================================================

        "official trailer",
        "movie trailer",
        "film trailer",
        "movie clip",
        "film clip",
        "tv clip",
        "full episode",
        "episode trailer",

        // ====================================================
        // MUSIC CONTENT
        //
        // IMPORTANT:
        // Do NOT block generic "music", "artist", "studio".
        // Creator-life / studio vlogs should still pass.
        // ====================================================

        "official music video",
        "official audio",
        "official lyric video",
        "lyric video",
        "lyrics video",
        "full song",
        "full album",
        "new single out now",
        "stream my song",
        "listen to my song",
        "listen now on spotify",
        "available on spotify",
        "spotify link",

        // ====================================================
        // COMPILATIONS / RANDOM CLIPS
        // ====================================================

        "best moments compilation",
        "funny compilation",
        "clip compilation",
        "highlights compilation",

        // ====================================================
        // SCREEN RECORDINGS / SOFTWARE DEMOS
        // ====================================================

        "screen recording",
        "software demo",
        "app demo",

        // ====================================================
        // EXTERNAL VIDEO PROMOTION
        // ====================================================

        "subscribe to youtube",
        "subscribe on youtube",
        "subscribe to my youtube",
        "full video on youtube",
        "watch full video on youtube",
        "watch on youtube",

        // ====================================================
        // COMPANY / RECRUITMENT PROMOTION
        // ====================================================

        "join our team",
        "join our company",
        "apply now",
        "we are hiring",
        "now hiring",
        "career opportunity",
        "job opening",
        "become part of our team"
    ];

    return hardBlocks.some(
        phrase => value.includes(phrase)
    );
}


// ============================================================
// MASTODON VLOG SCORE
// ============================================================

function calculateMastodonVlogScore(
    text = "",
    tags = []
) {

    const rawText =
        String(text || "")
            .toLowerCase();

    const value =
        rawText
            .replace(/[_#-]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();

    const safeTags =
        Array.isArray(tags)
            ? tags
                .map(
                    tag =>
                        String(tag || "")
                            .toLowerCase()
                            .replace(/[_#\s-]+/g, "")
                )
                .filter(Boolean)
            : [];


    // ====================================================
    // HARD BLOCK
    // ====================================================

    if (
        containsMastodonHardBlock(
            `${value} ${safeTags.join(" ")}`
        )
    ) {
        return 0;
    }


    // ====================================================
    // COMMERCIAL
    // ====================================================

    const commercialScore =
        getMastodonCommercialScore(
            value
        );

    if (
        commercialScore >= 4
    ) {
        return 0;
    }


    let score = 0;


    // ====================================================
    // VERY STRONG PERSONAL VLOG SIGNALS
    // ====================================================

    const veryStrongSignals = [

        "daily vlog",
        "mini vlog",

        "travel vlog",
        "food vlog",
        "family vlog",

        "college vlog",
        "student vlog",
        "lifestyle vlog",

        "day in my life",
        "a day in my life",
        "week in my life",

        "travel diary",
        "travel journal",

        "my day",
        "my trip",
        "my journey",

        "morning routine",
        "evening routine",
        "daily routine",

        "college life",
        "campus life",
        "student life",

        "life in ",
        "living in ",

        "come with me",
        "come along with me",

        "spend the day with me",
        "day with me",
        "a day with me",

        "join me for the day",
        "follow me for the day",

        "weekend in my life"
    ];


    const veryStrongHits =
        countSignals(
            value,
            veryStrongSignals
        );


    if (
        veryStrongHits > 0
    ) {

        score += 40;

        score +=
            Math.min(
                (veryStrongHits - 1) * 10,
                20
            );
    }


    // ====================================================
    // EXPLICIT VLOG WORD
    // ====================================================

    const explicitVlogSignals = [
        "vlog",
        "vlogging"
    ];


    const explicitVlogHits =
        countSignals(
            value,
            explicitVlogSignals
        );


    if (
        explicitVlogHits > 0
    ) {

        score += 35;
    }


    // ====================================================
    // PERSONAL EXPERIENCE
    // ====================================================

    const personalSignals = [

        "my life",
        "my morning",
        "my evening",
        "my weekend",

        "my vacation",
        "my holiday",

        "my family",

        "my college",
        "my university",
        "my campus",

        "my city",
        "my hometown",

        "our trip",
        "our journey",
        "our vacation",

        "we went",
        "we visited",
        "we travelled",
        "we traveled",

        "i went",
        "i visited",
        "i travelled",
        "i traveled",

        "today i",
        "today we",

        "i spent",
        "we spent",

        "i'm visiting",
        "im visiting",
        "i am visiting",

        "i explored",
        "we explored",

        "i tried",
        "we tried"
    ];


    const personalHits =
        countSignals(
            value,
            personalSignals
        );


    if (
        personalHits > 0
    ) {

        score += 25;

        score +=
            Math.min(
                (personalHits - 1) * 6,
                12
            );
    }


    // ====================================================
    // EXPERIENCE / LIFESTYLE
    // ====================================================

    const experienceSignals = [

        "road trip",

        "city walk",
        "walking around",

        "street food",

        "food tour",
        "food trip",

        "cafe hopping",
        "café hopping",

        "shopping day",

        "family time",

        "grwm",
        "get ready with me",

        "behind the scenes",

        "work day",
        "work life",

        "weekend trip",

        "exploring ",
        "explore with me"
    ];


    const experienceHits =
        countSignals(
            value,
            experienceSignals
        );


    if (
        experienceHits > 0
    ) {

        score += 18;

        score +=
            Math.min(
                (experienceHits - 1) * 5,
                10
            );
    }


    // ====================================================
    // GENERIC CONTEXT
    //
    // Helpful, but NEVER enough alone.
    // ====================================================

    const genericSignals = [

        "daily life",
        "everyday life",

        "travel",
        "travelling",
        "traveling",

        "trip",
        "vacation",
        "holiday",
        "journey",

        "weekend",

        "shopping",

        "family",

        "restaurant",
        "cafe",

        "breakfast",
        "lunch",
        "dinner",

        "market",

        "city",

        "beach",
        "mountain",

        "hotel",
        "hostel",

        "train",
        "flight",
        "airport",

        "festival",
        "celebration"
    ];


    const genericHits =
        countSignals(
            value,
            genericSignals
        );


    score +=
        Math.min(
            genericHits * 4,
            12
        );


    // ====================================================
    // VLOG HASHTAGS
    // ====================================================

    const strongTags =
        new Set([

            "vlog",
            "vlogging",

            "dailyvlog",
            "minivlog",

            "travelvlog",
            "foodvlog",
            "familyvlog",

            "collegevlog",
            "studentvlog",
            "lifestylevlog",

            "dayinmylife",
            "weekinmylife",

            // Country-specific vlog communities
            "indiavlog",
            "indianvlog",
            "indianvlogger"
        ]);


    const weakTags =
        new Set([

            "dailylife",
            "everydaylife",

            "lifestyle",

            "roadtrip",

            "vacation",
            "holiday",

            "citylife",

            "studentlife",
            "collegelife"
        ]);


    const strongTagHits =
        safeTags.filter(
            tag =>
                strongTags.has(tag)
        ).length;


    const weakTagHits =
        safeTags.filter(
            tag =>
                weakTags.has(tag)
        ).length;


    // ====================================================
    // EVIDENCE
    // ====================================================

    const strongTextEvidence =
        veryStrongHits +
        explicitVlogHits +
        personalHits;


    const supportingTextEvidence =
        experienceHits +
        genericHits;


    // ====================================================
    // STRONG VLOG HASHTAG
    //
    // Mastodon captions can be extremely short.
    // Therefore a real vlog-specific hashtag can be
    // meaningful evidence, but generic lifestyle tags
    // cannot independently prove a vlog.
    // ====================================================

    if (
        strongTagHits > 0
    ) {

        if (
            strongTextEvidence > 0
        ) {

            score +=
                Math.min(
                    strongTagHits * 15,
                    30
                );

        } else if (
            supportingTextEvidence > 0
        ) {

            score +=
                Math.min(
                    strongTagHits * 16,
                    32
                );

        } else {

            score +=
                Math.min(
                    strongTagHits * 10,
                    20
                );
        }
    }


    score +=
        Math.min(
            weakTagHits * 4,
            8
        );


    // ====================================================
    // SHORT MASTODON CAPTION SUPPORT
    //
    // Explicit vlog-community hashtag + at least some
    // lifestyle/context evidence can cross the threshold.
    // ====================================================

    if (
        strongTagHits > 0 &&
        supportingTextEvidence > 0
    ) {

        score += 18;
    }


    // ====================================================
    // COMMERCIAL PENALTY
    // ====================================================

    score -=
        commercialScore * 12;


    // ====================================================
    // QUALITY GATES
    // ====================================================

    /*
     * No personal/vlog evidence AND no vlog-specific hashtag:
     * generic India/travel/food/location tags cannot create
     * a vlog by themselves.
     */
    if (
        strongTextEvidence === 0 &&
        strongTagHits === 0
    ) {

        return Math.max(
            0,
            Math.min(
                Math.round(score),
                25
            )
        );
    }


    /*
     * A bare #vlog/#indiavlog on completely contextless
     * content is still not enough to automatically pass 40.
     */
    if (
        strongTextEvidence === 0 &&
        supportingTextEvidence === 0
    ) {

        return Math.max(
            0,
            Math.min(
                Math.round(score),
                30
            )
        );
    }


    // ====================================================
    // FINAL
    // ====================================================

    return Math.max(
        0,
        Math.min(
            Math.round(score),
            100
        )
    );
}


// ============================================================
// MASTODON HASHTAGS
// ============================================================

const MASTODON_HASHTAGS = {

  IN: [

    "india",
    "indiavlog",
    "indianvlogger",
    "indian",
    "dailyvlog",
    "minivlog",
    "dayinmylife",

    "travelindia",
    "indianfood",
    "delhi",
    "mumbai",
    "bengaluru",
    "chennai",
    "hyderabad",
    "kolkata",
    "kerala",
    "goa",
    "patna",
    "bihar",
    "punjab",
    "tamilvlog",
    "teluguvlog",
    "hindivlog"
],


    JP: [

        "japan",

        "tokyo",

        "osaka",

        "kyoto",

        "japantravel",

        "japanesefood",

        "travel",

        "food",

        "dailylife",

        "lifestyle"
    ],


    AE: [

        "uae",

        "dubai",

        "abudhabi",

        "dubailife",

        "dubaitravel",

        "travel",

        "food",

        "dailylife",

        "lifestyle"
    ],


    DE: [

        "germany",

        "deutschland",

        "berlin",

        "munich",

        "hamburg",

        "travel",

        "food",

        "dailylife",

        "lifestyle"
    ],


    BR: [

        "brazil",

        "brasil",

        "saopaulo",

        "riodejaneiro",

        "viagem",

        "comida",

        "travel",

        "food",

        "lifestyle"
    ],


 DEFAULT: [

    // PERSONAL DAILY VLOGS
    "dayinmylife",
    "dailyvlog",
    "minivlog",

    // TRAVEL AND FOOD VLOGS
    "travelvlog",
    "foodvlog",

    // FAMILY AND STUDENT VLOGS
    "familyvlog",
    "collegevlog",
    "studentvlog"
]
};


// ============================================================
// SELECT MASTODON HASHTAGS
// ============================================================

function getMastodonHashtags(countryCode) {

    const country =
        String(
            countryCode || "GLOBAL"
        )
            .trim()
            .toUpperCase();


    const globalTags =
        MASTODON_HASHTAGS.DEFAULT || [];


    // ========================================================
    // GLOBAL DISCOVERY
    //
    // GLOBAL means genuinely global.
    // Do NOT mix country-specific hashtags here.
    // ========================================================

if (
    !country ||
    country === "GLOBAL"
) {

    return [
        ...new Set(globalTags)
    ].slice(0, 12);
}

    


    // ========================================================
    // COUNTRY DISCOVERY
    //
    // IMPORTANT:
    //
    // IN request  -> only Indian/local hashtags
    // JP request  -> only Japanese/local hashtags
    // BR request  -> only Brazilian/local hashtags
    //
    // Global fallback Android/manager handle karega.
    // ========================================================

    const localTags =
        MASTODON_HASHTAGS[country] || [];

        const dynamicCityOffset = Math.floor(Date.now() / (10 * 60 * 1000)) * 4;
    const universalPlan = buildUniversalDiscoveryPlan(country, dynamicCityOffset);
    const mergedTags = [
        ...new Set([
            ...localTags,
            ...(universalPlan.mastodonTags || [])
        ])
    ];

    if (mergedTags.length > 0) {
        return mergedTags.slice(0, 8);
    }



    if (localTags.length > 0) {

    const uniqueTags = [
        ...new Set(localTags)
    ];

    const windowSize = Math.min(
        8,
        uniqueTags.length
    );

    const start =
        uniqueTags.length > windowSize
            ? (
                Math.floor(Date.now() / 86400000) * 7
            ) % uniqueTags.length
            : 0;

    const rotatedTags = [];

    for (let i = 0; i < windowSize; i++) {

        rotatedTags.push(
            uniqueTags[
                (start + i) % uniqueTags.length
            ]
        );
    }

    return rotatedTags;
}


    // ========================================================
    // UNKNOWN COUNTRY
    //
    // Country configuration nahi hai to random country content
    // pretend nahi karenge.
    //
    // Global discovery use karenge as safe fallback.
    // ========================================================

    
const countryName =
    getCountryDisplayName(country);

const countryTag =
    countryName
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]/g, "");

const countryVlogTag =
    countryTag
        ? `${countryTag}vlog`
        : "";

return [

    ...new Set(

        [

            // Country-specific hashtags
            countryTag,
            countryVlogTag,

            // Personal vlog discovery
            "dayinmylife",
            "dailyvlog",
            "minivlog",

            // Lifestyle discovery
            "travelvlog",
            "foodvlog",
            "lifestyle"

        ].filter(Boolean)

    )

].slice(0, 8);

}

// ============================================================
// PART 2 END
// PART 3 MUST BE PASTED DIRECTLY BELOW THIS LINE
// ============================================================


// ============================================================
// FETCH ONE MASTODON HASHTAG
// ============================================================

async function fetchMastodonHashtag(
    host,
    hashtag,
    maxId = null
) {

    const controller =
        new AbortController();

    const timeout =
        setTimeout(
            () => controller.abort(),
            MASTODON_TIMEOUT_MS
        );


    try {

        const safeHost =
            String(host || "")
                .trim()
                .toLowerCase();


        const safeTag =
            String(hashtag || "")
                .trim()
                .replace(/^#/, "");


        if (
            !safeHost ||
            !safeTag
        ) {

            return {
                hashtag: safeTag,
                statuses: [],
                authRequired: false,
                status: 0,
                nextMaxId: null,
                hasMore: false
            };
        }


        // ====================================================
        // PARAMETERS
        // ====================================================

        const params =
            new URLSearchParams();


        params.set(
            "only_media",
            "true"
        );


        params.set(
            "limit",
            "40"
        );


        /*
         * IMPORTANT:
         *
         * Har hashtag ka APNA max_id aayega.
         */
        if (maxId) {

            params.set(
                "max_id",
                String(maxId)
            );
        }


        // ====================================================
        // URL
        // ====================================================

        const url =
            `https://${safeHost}` +
            `/api/v1/timelines/tag/` +
            `${encodeURIComponent(safeTag)}` +
            `?${params.toString()}`;


        // ====================================================
        // HEADERS
        // ====================================================

        const headers = {

            "Accept":
                "application/json",

            "User-Agent":
                "Vlogger/1.0"
        };


        /*
         * Token sirf mastodon.social ko.
         *
         * Kisi unknown host ko token forward nahi hoga.
         */
        if (
            safeHost === "mastodon.social" &&
            MASTODON_ACCESS_TOKEN
        ) {

            headers.Authorization =
                `Bearer ${MASTODON_ACCESS_TOKEN}`;
        }


        console.log(
            `🐘 MASTODON TAG REQUEST` +
            ` | tag=${safeTag}` +
            ` | maxId=${maxId || "FIRST"}`
        );


        // ====================================================
        // REQUEST
        // ====================================================

        const response =
            await fetch(
                url,
                {
                    method: "GET",
                    headers,
                    signal:
                        controller.signal
                }
            );


        const body =
            await response.text();


        // ====================================================
        // AUTH / RESTRICTED
        // ====================================================

        if (
            response.status === 401 ||
            response.status === 403 ||
            response.status === 422
        ) {

            return {
                hashtag: safeTag,
                statuses: [],
                authRequired: true,
                status: response.status,
                nextMaxId: null,
                hasMore: false
            };
        }


        // ====================================================
        // HTTP ERROR
        // ====================================================

        if (!response.ok) {

            console.log(
                `❌ MASTODON TAG FAILED` +
                ` | tag=${safeTag}` +
                ` | status=${response.status}` +
                ` | body=${body.substring(0, 200)}`
            );


            return {
                hashtag: safeTag,
                statuses: [],
                authRequired: false,
                status: response.status,
                nextMaxId: null,
                hasMore: false
            };
        }


        // ====================================================
        // JSON
        // ====================================================

        let data;


        try {

            data =
                JSON.parse(
                    body
                );

        } catch {

            return {
                hashtag: safeTag,
                statuses: [],
                authRequired: false,
                status: response.status,
                nextMaxId: null,
                hasMore: false
            };
        }


        const statuses =
            Array.isArray(data)
                ? data
                : [];


        // ====================================================
        // FIND NEXT max_id FOR THIS HASHTAG
        // ====================================================

        let nextMaxId =
            null;


        for (
            const status
            of statuses
        ) {

            const id =
                String(
                    status?.id ||
                    ""
                )
                    .trim();


            /*
             * Mastodon status IDs on this endpoint are
             * numeric strings.
             */
            if (
                !/^\d+$/.test(id)
            ) {
                continue;
            }


            if (
                nextMaxId === null ||
                BigInt(id) <
                    BigInt(nextMaxId)
            ) {

                nextMaxId =
                    id;
            }
        }


        // ====================================================
        // PREVENT STUCK CURSOR
        // ====================================================

        const cursorMoved =
            maxId === null ||
            (
                nextMaxId !== null &&
                String(nextMaxId) !==
                    String(maxId)
            );


        /*
         * Don't require statuses.length === 40.
         *
         * Some timelines can return fewer results while an
         * older max_id is still useful.
         *
         * Query is continued only while its boundary moves.
         */
        const hasMore =
            statuses.length > 0 &&
            nextMaxId !== null &&
            cursorMoved;


        console.log(
            `✅ MASTODON TAG` +
            ` | tag=${safeTag}` +
            ` | statuses=${statuses.length}` +
            ` | nextMaxId=${nextMaxId || "NONE"}` +
            ` | hasMore=${hasMore}`
        );


        return {

            hashtag:
                safeTag,

            statuses,

            authRequired:
                false,

            status:
                response.status,

            nextMaxId,

            hasMore
        };


    } catch (error) {

        console.log(
            `❌ MASTODON TAG ERROR` +
            ` | host=${host}` +
            ` | tag=${hashtag}` +
            ` | error=${error?.message || "unknown"}`
        );


        return {

            hashtag:
                String(
                    hashtag ||
                    ""
                ),

            statuses: [],

            authRequired:
                false,

            status:
                0,

            nextMaxId:
                null,

            hasMore:
                false
        };


    } finally {

        clearTimeout(
            timeout
        );
    }
}

function encodeMastodonCursor(
    state
) {

    try {

        return Buffer
            .from(
                JSON.stringify(
                    state
                ),
                "utf8"
            )
            .toString(
                "base64url"
            );

    } catch (error) {

        console.log(
            `❌ MASTODON CURSOR ENCODE ERROR` +
            ` | error=${error?.message || error}`
        );

        return null;
    }
}


function decodeMastodonCursor(
    encodedCursor
) {

    if (!encodedCursor) {
        return null;
    }


    try {

        const json =
            Buffer
                .from(
                    String(
                        encodedCursor
                    ),
                    "base64url"
                )
                .toString(
                    "utf8"
                );


        const parsed =
            JSON.parse(
                json
            );


        if (
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed)
        ) {

            return null;
        }


        return parsed;


    } catch (error) {

        console.log(
            `❌ MASTODON CURSOR DECODE ERROR` +
            ` | error=${error?.message || error}`
        );

        return null;
    }
}

function diversifyByCreator(
    items,
    limit,
    creatorKeyGetter
) {

    const safeItems =
        Array.isArray(items)
            ? items.filter(Boolean)
            : [];


    const safeLimit =
        Math.max(
            Number(limit) || 0,
            0
        );


    if (
        safeItems.length === 0 ||
        safeLimit === 0
    ) {
        return [];
    }


    // ========================================================
    // GROUP BY CREATOR
    // ========================================================

    const groups =
        new Map();


    let unknownIndex = 0;


    for (
        const item
        of safeItems
    ) {

        let creatorKey =
            cleanText(
                creatorKeyGetter(item)
            )
                .toLowerCase();


        /*
         * Missing creator ID wale unrelated videos ko
         * ek hi creator mat samajhna.
         */
        if (!creatorKey) {

            const fallbackId =
                cleanText(
                    item?.id
                ) ||
                cleanText(
                    item?.uniqueId
                ) ||
                cleanText(
                    item?.videoUrl
                );


            creatorKey =
                fallbackId
                    ? `unknown:${fallbackId}`
                    : `unknown:${unknownIndex++}`;
        }


        if (
            !groups.has(
                creatorKey
            )
        ) {

            groups.set(
                creatorKey,
                []
            );
        }


        groups
            .get(creatorKey)
            .push(item);
    }


    // ========================================================
    // ROUND-ROBIN
    // ========================================================

    const creatorGroups =
        Array.from(
            groups.values()
        );


    const result = [];

    let round = 0;


    while (
        result.length < safeLimit
    ) {

        let addedThisRound =
            false;


        for (
            const creatorItems
            of creatorGroups
        ) {

            const item =
                creatorItems[round];


            if (!item) {
                continue;
            }


            result.push(
                item
            );


            addedThisRound =
                true;


            if (
                result.length >=
                safeLimit
            ) {
                break;
            }
        }


        if (!addedThisRound) {
            break;
        }


        round++;
    }


    return result;
}


// ============================================================
// MASTODON CREATOR-FIRST COUNTRY DETECTION
// ============================================================

function getMastodonCreatorCountryConfidence(
    countryCode,
    account
) {

    const country =
        cleanText(countryCode || "GLOBAL")
            .toUpperCase();

    if (!country || country === "GLOBAL") {
        return 0;
    }

    if (!account || typeof account !== "object") {
        return 0;
    }

    const creatorKey =
        cleanText(account.url) ||
        cleanText(account.acct) ||
        cleanText(account.id);

    if (!creatorKey) {
        return 0;
    }

    const cacheKey =
        `${country}:${creatorKey.toLowerCase()}`;

    const cached =
        mastodonCreatorCountryCache.get(cacheKey);

    const now = Date.now();

    if (
        cached &&
        now - cached.updatedAt <
            MASTODON_CREATOR_COUNTRY_TTL_MS
    ) {
        return cached.confidence;
    }

    // --------------------------------------------------------
    // PROFILE LOCATION FIELDS
    // --------------------------------------------------------

    const profileFields =
        Array.isArray(account.fields)
            ? account.fields
                .filter(field => {

                    const name =
                        cleanText(field?.name);

                    return /location|country|city|based|residence|home|address/i
                        .test(name);
                })
                .map(field => {

                    const name =
                        cleanText(field?.name);

                    const value =
                        stripHtml(field?.value || "");

                    return `${name} ${value}`.trim();
                })
                .filter(Boolean)
                .join(" ")
            : "";

    // --------------------------------------------------------
    // PROFILE LOCATION
    // --------------------------------------------------------

    const accountLocation =
        stripHtml(account.location || "");

    // --------------------------------------------------------
    // BIO: ONLY LOCATION-CONTEXT SIGNALS
    // --------------------------------------------------------

    const accountNote =
        stripHtml(account.note || "");

    const hasLocationContext =
        /\b(based\s+in|living\s+in|live\s+in|located\s+in|resident\s+of|originally\s+from|from)\b/i
            .test(accountNote);

    const locationBio =
        hasLocationContext
            ? accountNote
            : "";

    // --------------------------------------------------------
    // CREATOR PROFILE SIGNAL
    // --------------------------------------------------------

    const profileText =
        [
            profileFields,
            accountLocation,
            locationBio
        ]
            .filter(Boolean)
            .join(" ");

    const confidence =
    calculateCreatorProfileCountryScore(
        {
            location: accountLocation,
            note: accountNote,
            fields: account.fields,
            displayName: account.display_name,
            handle: account.acct
        },
        country
    );

    // --------------------------------------------------------
    // CACHE RESULT
    // --------------------------------------------------------

    if (
        mastodonCreatorCountryCache.size >=
        MASTODON_CREATOR_COUNTRY_CACHE_LIMIT
    ) {

        const oldestKey =
            mastodonCreatorCountryCache.keys()
                .next()
                .value;

        if (oldestKey) {
            mastodonCreatorCountryCache.delete(oldestKey);
        }
    }

    mastodonCreatorCountryCache.set(
        cacheKey,
        {
            confidence,
            updatedAt: now
        }
    );

    return confidence;
}

// ============================================================
// FETCH MASTODON VLOGS
// ============================================================

async function fetchMastodonVlogs(
    countryCode,
    requestedLimit,
    encodedCursor = null,
    includeSavedCreators = false
) {

    const country =
        String(
            countryCode ||
            "GLOBAL"
        )
            .trim()
            .toUpperCase();


    const limit =
        Math.min(
            Math.max(
                Number(
                    requestedLimit
                ) || 10,
                1
            ),
            30
        );


    // const host =
    //     "mastodon.social";
    const hosts =
    getMastodonInstances(country);


    const hashtags =
        getMastodonHashtags(
            country
        );


    // ========================================================
    // DECODE OUR PAGINATION STATE
    // ========================================================

    const decodedState =
        decodeMastodonCursor(
            encodedCursor
        );

    const cursorMap =
        decodedState &&
        typeof decodedState === "object" &&
        !Array.isArray(decodedState) &&
        decodedState.cursors &&
        typeof decodedState.cursors === "object" &&
        !Array.isArray(decodedState.cursors)
            ? decodedState.cursors
            : {};


    const previouslyReturned =
        new Set(
            decodedState &&
            typeof decodedState === "object" &&
            !Array.isArray(decodedState) &&
            Array.isArray(decodedState.seen)
                ? decodedState.seen
                    .map(
                        id =>
                            cleanText(id)
                    )
                    .filter(Boolean)
                : []
        );


    const firstPage =
        !encodedCursor;


    console.log(
        `🐘 MASTODON START` +
        ` | country=${country}` +
        ` | limit=${limit}` +
        ` | page=${firstPage ? "FIRST" : "CONTINUE"}` +
        ` | activeCursors=${Object.keys(cursorMap).length}` +
        ` | previouslyReturned=${previouslyReturned.size}` +
        ` | tags=${hashtags.join(",")}`
    );


    // ========================================================
    // BUILD REQUESTS
    // ========================================================


    // ========================================================
// BUILD COUNTRY + INSTANCE REQUESTS
// ========================================================

const requestTags = [];

const hasCompositeCursor =
    Object.keys(cursorMap).some(
        key => key.includes("::")
    );

// Old pagination cursor ko safely migrate karne ke liye.
const legacyCursorFormat =
    !firstPage &&
    !hasCompositeCursor;

for (const host of hosts) {

    for (const hashtag of hashtags) {

        const cursorKey =
            `${host}::${hashtag}`;

        if (
            !firstPage &&
            !legacyCursorFormat &&
            !Object.prototype.hasOwnProperty.call(
                cursorMap,
                cursorKey
            )
        ) {
            continue;
        }

        requestTags.push({
            host,
            hashtag,
            cursorKey
        });
    }
}
    
    // const requestTags = [];


    // for (
    //     const hashtag
    //     of hashtags
    // ) {

    //     /*
    //      * On later pages an exhausted hashtag must NOT restart
    //      * from page 1.
    //      */
    //     if (
    //         !firstPage &&
    //         !Object.prototype.hasOwnProperty.call(
    //             cursorMap,
    //             hashtag
    //         )
    //     ) {

    //         console.log(
    //             `⏭️ MASTODON TAG EXHAUSTED` +
    //             ` | tag=${hashtag}`
    //         );

    //         continue;
    //     }


    //     requestTags.push(
    //         hashtag
    //     );
    // }


    // ========================================================
    // PARALLEL HASHTAG REQUESTS
    // ========================================================

    // const responses =
    //     await Promise.all(
    //         requestTags.map(
    //             hashtag =>
    //                 fetchMastodonHashtag(
    //                     host,
    //                     hashtag,
    //                     firstPage
    //                         ? null
    //                         : cursorMap[hashtag]
    //                 )
    //         )
    //     );

    // ========================================================
// PARALLEL INSTANCE + HASHTAG REQUESTS
// ========================================================

const responses =
    await Promise.all(
        requestTags.map(async request => {

            const result =
                await fetchMastodonHashtag(
                    request.host,
                    request.hashtag,

                    firstPage || legacyCursorFormat
                        ? null
                        : cursorMap[request.cursorKey]
                );

            return {
                ...result,
                host: request.host,
                cursorKey: request.cursorKey
            };
        })
    );

    // ========================================================
    // BUILD NEXT PER-HASHTAG CURSORS
    // ========================================================

    const nextCursorMap = {};


    let authRestrictedInstances =
        0;

    let searchesSuccessful =
        0;


    for (
        const result
        of responses
    ) {

        if (
            result.authRequired
        ) {

            authRestrictedInstances++;
        }


        if (
            result.status >= 200 &&
            result.status < 300
        ) {

            searchesSuccessful++;
        }


        /*
         * Only keep a hashtag active if its own cursor
         * actually moved.
         */
        if (
            result.status >= 200 &&
            result.status < 300 &&
            result.hasMore &&
            result.nextMaxId
        ) {

            // nextCursorMap[
            //     result.hashtag
            // ] =
            //     result.nextMaxId;

            nextCursorMap[
    result.cursorKey
] =
    result.nextMaxId;
            
        }
    }


    // ========================================================
    // COMBINE ALL STATUSES
    // ========================================================

    const allStatuses =
    responses.flatMap(result => {

        if (!Array.isArray(result.statuses)) {
            return [];
        }

        return result.statuses.map(status => ({
            ...status,

            _instanceHost:
                cleanText(result.host)
        }));
    });

// ========================================================
// PATCH 1 — MERGE SAVED MASTODON CREATOR POSTS
// ========================================================

if (includeSavedCreators) {

    const savedCreatorStatuses =
        await fetchSavedMastodonCreatorStatuses(country);

    if (savedCreatorStatuses.length > 0) {

        allStatuses.push(
            ...savedCreatorStatuses
        );
    }

    console.log(
        `🐘 MASTODON SAVED CREATOR MERGE` +
        ` | country=${country}` +
        ` | creatorsFetched=${savedCreatorStatuses.length > 0 ? "yes" : "no"}` +
        ` | totalStatuses=${savedCreatorStatuses.length}`
    );
}
    

    console.log(
        `🐘 MASTODON RAW` +
        ` | statuses=${allStatuses.length}`
    );


    // ========================================================
    // DEDUPE
    // ========================================================

    const uniqueMap =
        new Map();


    let oldPageDuplicates =
        0;

    let samePageDuplicates =
        0;


    for (
        const status
        of allStatuses
    ) {

        if (!status?.id) {
            continue;
        }


        /*
         * URI is preferable because same post may occur under
         * several hashtags.
         */
        const key =
            cleanText(
                status?.uri
            ) ||
            cleanText(
                status?.url
            ) ||
            cleanText(
                status?.id
            );


        if (!key) {
            continue;
        }


        // ----------------------------------------------------
        // PREVIOUS PAGE
        // ----------------------------------------------------

        if (
            previouslyReturned.has(
                key
            )
        ) {

            oldPageDuplicates++;

            console.log(
                `♻️ MASTODON OLD PAGE SKIP` +
                ` | id=${status?.id || "unknown"}`
            );

            continue;
        }


        // ----------------------------------------------------
        // CURRENT PAGE
        // ----------------------------------------------------

        if (
            uniqueMap.has(
                key
            )
        ) {

            samePageDuplicates++;

            continue;
        }


        uniqueMap.set(
            key,
            status
        );
    }


    const uniqueStatuses =
        Array.from(
            uniqueMap.values()
        );


    console.log(
        `🐘 MASTODON UNIQUE` +
        ` | statuses=${uniqueStatuses.length}` +
        ` | oldDuplicates=${oldPageDuplicates}` +
        ` | samePageDuplicates=${samePageDuplicates}`
    );


    // ========================================================
    // PROCESS STATUSES
    // ========================================================

    const candidates = [];
    const creatorSeeds = [];


    let videoStatuses = 0;

    let vlogPassed = 0;

    let commercialBlocked = 0;

    let hardBlocked = 0;

    let lowVlogScore = 0;

    let sensitiveBlocked = 0;

    let botsBlocked = 0;


    for (
        const status
        of uniqueStatuses
    ) {

        try {

            // =================================================
            // SENSITIVE
            // =================================================

            if (
                status?.sensitive === true
            ) {

                sensitiveBlocked++;

                continue;
            }


            // =================================================
            // BOT
            // =================================================

            if (
                status?.account?.bot === true
            ) {

                botsBlocked++;

                continue;
            }


            // =================================================
            // VIDEO
            // =================================================

            const attachments =
                Array.isArray(
                    status?.media_attachments
                )
                    ? status.media_attachments
                    : [];


            const video =
                attachments.find(
                    media => {

                        const type =
                            String(
                                media?.type ||
                                ""
                            )
                                .toLowerCase();


                        return (
                            type === "video" &&
                            (
                                media?.url ||
                                media?.remote_url
                            )
                        );
                    }
                );


            if (!video) {
                continue;
            }


            videoStatuses++;


            // =================================================
            // TEXT
            // =================================================

            const description =
                stripHtml(
                    status?.content ||
                    ""
                );


            const mediaDescription =
                cleanText(
                    video?.description
                );


            const accountNote =
                stripHtml(
                    status?.account?.note ||
                    ""
                );


            // =================================================
// CREATOR PROFILE LOCATION FIELDS
// =================================================

const accountProfileFields =
    Array.isArray(status?.account?.fields)
        ? status.account.fields
            .map(field => {

                const name =
                    cleanText(field?.name);

                const value =
                    stripHtml(field?.value || "");

                return `${name} ${value}`.trim();

            })
            .filter(Boolean)
            .join(" ")
        : "";


            const tags =
                Array.isArray(
                    status?.tags
                )
                    ? status.tags
                        .map(
                            tag =>
                                cleanText(
                                    tag?.name
                                )
                        )
                        .filter(Boolean)
                    : [];


            const postText =
                [
                    description,
                    mediaDescription,
                    tags.join(" ")
                ]
                    .filter(Boolean)
                    .join(" ")
                    .replace(
                        /\s+/g,
                        " "
                    )
                    .trim();


            const moderationText =
                [
                    description,
                    mediaDescription,
                    accountNote,
                    tags.join(" ")
                ]
                    .filter(Boolean)
                    .join(" ")
                    .replace(
                        /\s+/g,
                        " "
                    )
                    .trim();

// =================================================
// ADULT CONTENT + CONTENT WARNING HARD BLOCK
// =================================================

const mastodonAdultText = [
    moderationText,
    status?.spoiler_text,
    status?.account?.username,
    status?.account?.acct,
    status?.account?.display_name
].filter(Boolean).join(" ");

if (
    status?.sensitive === true ||
    isBlockedCreatorIdentity(
        status?.account?.display_name,
        status?.account?.username,
        status?.account?.acct,
        status?.account?.id
    ) ||
    isAdultContent(mastodonAdultText)
) {
    sensitiveBlocked++;

    console.log(
        `🚫 MASTODON ADULT BLOCK` +
        ` | id=${status?.id || "unknown"}` +
        ` | sensitive=${status?.sensitive === true}`
    );

    continue;
}
            
            // =================================================
            // HARD BLOCK
            // =================================================

            if (
                containsMastodonHardBlock(
                    moderationText
                )
            ) {

                hardBlocked++;


                console.log(
                    `🚫 MASTODON HARD BLOCK` +
                    ` | id=${status?.id || "unknown"}` +
                    ` | creator=${cleanText(status?.account?.display_name)}` +
                    ` | tags=${tags.join(",")}` +
                    ` | text=${description.substring(0, 200)}`
                );


                continue;
            }


            // =================================================
            // COMMERCIAL
            // =================================================

            const commercialScore =
                getMastodonCommercialScore(
                    moderationText
                );


            if (
                commercialScore >= 4
            ) {

                commercialBlocked++;


                console.log(
                    `🚫 MASTODON COMMERCIAL BLOCK` +
                    ` | id=${status?.id || "unknown"}` +
                    ` | score=${commercialScore}` +
                    ` | creator=${cleanText(status?.account?.display_name)}` +
                    ` | tags=${tags.join(",")}` +
                    ` | text=${description.substring(0, 200)}`
                );


                continue;
            }


            // =================================================
            // VLOG SCORE
            // =================================================

            const vlogScore =
                calculateMastodonVlogScore(
                    postText,
                    tags
                );


            // =================================================
            // LANGUAGE
            // =================================================

            const detectedLanguage =
                normalizeMastodonLanguage(
                    status?.language
                );


            // =================================================
            // COUNTRY
            // =================================================

   
   // =================================================
// PATCH 1 — CREATOR + POST COUNTRY DETECTION
// =================================================


// 1. Creator profile country confidence
const profileCreatorCountryConfidence =
    getMastodonCreatorCountryConfidence(
        country,
        status?.account
    );

// 2. Previously verified saved creator country
const savedCreatorCountry =
    cleanText(
        status?._vloggerSavedCreatorCountry
    ).toUpperCase();

const savedCreatorCountryConfidence =
    safeNumber(
        status?._vloggerSavedCreatorCountryConfidence
    );

const hasVerifiedSavedCreatorCountry =
    savedCreatorCountry ===
        cleanText(country).toUpperCase() &&
    savedCreatorCountryConfidence >= 70;

// 3. Keep strongest verified creator evidence
const creatorCountryConfidence =
    Math.max(
        profileCreatorCountryConfidence,
        hasVerifiedSavedCreatorCountry
            ? savedCreatorCountryConfidence
            : 0
    );

            const mastodonHandleTldMatch =
    /^[A-Z]{2}$/.test(country) &&
    (
        hasMatchingCountryHandleTld(status?.account?.acct, country) ||
        hasMatchingCountryHandleTld(status?._instanceHost, country)
    );

const creatorCountryConfidence =
    Math.max(
        profileCreatorCountryConfidence,
        hasVerifiedSavedCreatorCountry
            ? savedCreatorCountryConfidence
            : 0,
        mastodonHandleTldMatch ? 85 : 0
    );


// 4. Actual vlog post country confidence
const postCountryConfidence =
    calculateMastodonCountryScore(
        country,
        postText,
        detectedLanguage,
        tags
    );

// 5. Keep strongest available signal
const countryConfidence =
    Math.min(
        100,
        Math.max(
            creatorCountryConfidence,
            postCountryConfidence
        )
    );

            // =================================================
            // ENGAGEMENT
            // =================================================

            const likes =
                safeNumber(
                    status?.favourites_count
                );


            const comments =
                safeNumber(
                    status?.replies_count
                );


            const shares =
                safeNumber(
                    status?.reblogs_count
                );


            const engagementScore =
                likes +
                (comments * 2) +
                (shares * 3);


            // =================================================
            // CREATOR
            // =================================================

            const creatorName =
                cleanText(
                    status?.account
                        ?.display_name
                ) ||
                cleanText(
                    status?.account
                        ?.username
                ) ||
                "Mastodon";


            const creatorId =
                cleanText(
                    status?.account
                        ?.acct
                ) ||
                cleanText(
                    status?.account
                        ?.id
                );


            // =================================================
            // VIDEO URL
            // =================================================

            const videoUrl =
                cleanText(
                    video?.url
                ) ||
                cleanText(
                    video?.remote_url
                );


            if (!videoUrl) {
                continue;
            }


            const thumbnailUrl =
                cleanText(
                    video?.preview_url
                ) ||
                null;


            // =================================================
            // ID
            // =================================================

            const statusId =
                cleanText(
                    status?.id
                );


            if (!statusId) {
                continue;
            }


            const originalPostUrl =
                cleanText(
                    status?.url
                ) ||
                cleanText(
                    status?.uri
                ) ||
                null;


            // =================================================
            // CANDIDATE
            // =================================================
const candidate = {
            

                uniqueId:
                    `mastodon_${statusId}`,

                
                /*
                 * Internal pagination/dedupe key.
                 * API response can contain it; Android can
                 * simply ignore unknown fields if not modeled.
                 */

                creatorCountry:
    creatorCountryConfidence >= 70
        ? country
        : "UNKNOWN",

creatorCountryConfidence:
    creatorCountryConfidence,
                
                paginationKey:
                    cleanText(
                        status?.uri
                    ) ||
                    cleanText(
                        status?.url
                    ) ||
                    statusId,

                provider:
                    "mastodon",
                
                videoUrl,

                thumbnailUrl,

                originalPostUrl,

                title:
                    description
                        .replace(
                            /\s+/g,
                            " "
                        )
                        .trim()
                        .slice(
                            0,
                            180
                        ),

                description:
                    postText
                        .replace(
                            /\s+/g,
                            " "
                        )
                        .trim()
                        .slice(
                            0,
                            1000
                        ),

                creatorId,

                creatorAccountId:
    cleanText(status?.account?.id),

creatorInstanceHost:
    cleanText(status?._instanceHost),
             

    creatorHandle:
        cleanText(
            status?.account?.acct
        ) ||
        cleanText(
            status?.account?.username
        ) ||
        "",          
                creatorName,

                creatorAvatar:
                    cleanText(
                        status?.account
                            ?.avatar
                    ) ||
                    null,

                language:
                    detectedLanguage,

                detectedCountry:
                    countryConfidence >= 60
                        ? country
                        : null,

                views:
                    0,

                likes,

                comments,

                shares,

                publishedAt:
                    status?.created_at
                        ? (
                            Date.parse(
                                status.created_at
                            ) || 0
                        )
                        : 0,

                countryConfidence:
                    Math.min(
                        Math.max(
                            countryConfidence,
                            0
                        ),
                        100
                    ),

                vlogScore:
                    Math.min(
                        Math.max(
                            vlogScore,
                            0
                        ),
                        100
                    ),

               engagementScore
};

creatorSeeds.push(candidate);

if (vlogScore < 16 && safeNumber(candidate?.countryConfidence) < 55) {


    lowVlogScore++;

    console.log(
        `📉 MASTODON LOW VLOG` +
        ` | id=${statusId}` +
        ` | score=${vlogScore}` +
        ` | creator=${creatorName}` +
        ` | tags=${tags.join(",")}`
    );

    continue;
}

vlogPassed++;
candidates.push(candidate);


        } catch (error) {

            console.log(
                `🐘 MASTODON STATUS SKIP` +
                ` | id=${status?.id || "unknown"}` +
                ` | error=${error?.message || "unknown"}`
            );
        }
    }


    // ========================================================
    // SORT
    // ========================================================

    candidates.sort(
        (a, b) => {

            if (
                b.countryConfidence !==
                a.countryConfidence
            ) {

                return (
                    b.countryConfidence -
                    a.countryConfidence
                );
            }


            if (
                b.vlogScore !==
                a.vlogScore
            ) {

                return (
                    b.vlogScore -
                    a.vlogScore
                );
            }


            if (
                b.engagementScore !==
                a.engagementScore
            ) {

                return (
                    b.engagementScore -
                    a.engagementScore
                );
            }


            return (
                b.publishedAt -
                a.publishedAt
            );
        }
    );


    // ========================================================
    // TIERS
    // ========================================================

    // const strongCountry =
    //     candidates.filter(
    //         item =>
    //             item.countryConfidence >= 70
    //     );


    // const possibleCountry =
    //     candidates.filter(
    //         item =>
    //             item.countryConfidence >= 35 &&
    //             item.countryConfidence < 70
    //     );

const strongCountry =
    candidates.filter(
        item =>
            item.countryConfidence >= 60
    );


const possibleCountry =
    candidates.filter(
        item =>
            item.countryConfidence >= 30 &&
            item.countryConfidence < 60
    );


const weakCountry =
    candidates.filter(
        item =>
            item.countryConfidence < 30
    );


// ========================================================
// LOCAL-FIRST / GLOBAL-FALLBACK GATE
//
// Country request:
//     STRONG + POSSIBLE only.
//
// GLOBAL request:
//     all valid vlog candidates.
//
// IMPORTANT:
// Global fallback yahan country response ke andar mix
// nahi hoga. Android discovery manager GLOBAL request
// separately karega when local supply is low.
// ========================================================

const isGlobalRequest =
    country === "GLOBAL";


const rankedByCountry =
    isGlobalRequest
        ? candidates
        : [
            ...strongCountry,
            ...possibleCountry
        ];


console.log(
    `🌍 MASTODON COUNTRY GATE` +
    ` | country=${country}` +
    ` | strong=${strongCountry.length}` +
    ` | possible=${possibleCountry.length}` +
    ` | weak=${weakCountry.length}` +
    ` | eligible=${rankedByCountry.length}` +
    ` | weakAllowed=${isGlobalRequest}`
);


const videos =
    diversifyByCreator(
        rankedByCountry,
        limit,

        item =>
            item?.creatorId ||
            item?.creatorName ||
            ""
    );

    const finalCreatorCount =
    new Set(
        videos
            .map(
                item =>
                    cleanText(
                        item?.creatorId ||
                        item?.creatorName
                    )
                        .toLowerCase()
            )
            .filter(Boolean)
    ).size;


console.log(
    `🐘 MASTODON DIVERSITY` +
    ` | candidates=${rankedByCountry.length}` +
    ` | returned=${videos.length}` +
    ` | creators=${finalCreatorCount}`
);


    // ========================================================
    // SEEN STATE
    // ========================================================

    /*
     * IMPORTANT:
     * Only videos ACTUALLY returned to Android are remembered.
     */

    const returnedKeys =
        videos
            .map(
                item =>
                    cleanText(
                        item?.paginationKey
                    )
            )
            .filter(Boolean);


    const seenForNextPage =
        [
            ...previouslyReturned,
            ...returnedKeys
        ]
            .filter(
                (
                    value,
                    index,
                    array
                ) =>
                    array.indexOf(value) ===
                    index
            )
            .slice(-200);


    // Remove internal field before response.
    for (
        const item
        of videos
    ) {

        delete item.paginationKey;
    }


    // ========================================================
    // NEXT CURSOR
    // ========================================================

    const hasMore =
        Object.keys(
            nextCursorMap
        ).length > 0;


    const nextCursor =
        hasMore
            ? encodeMastodonCursor({
                cursors:
                    nextCursorMap,

                seen:
                    seenForNextPage
            })
            : null;


    // ========================================================
    // DEBUG
    // ========================================================

    const debug = {

        instancesAttempted:
    hosts.length,

        instances:
    hosts,
        
        hashtagsAttempted:
    requestTags.length,

        
        hashtagsSuccessful:
            searchesSuccessful,

        hashtags,

        activeHashtags:
            Object.keys(
                nextCursorMap
            ).length,

        authRestrictedInstances,

        statusesReceived:
            allStatuses.length,

        uniqueStatuses:
            uniqueStatuses.length,

        oldPageDuplicates,

        samePageDuplicates,

        videoStatuses,

        vlogPassed,

        candidates:
            candidates.length,

        commercialBlocked,

        hardBlocked,

        lowVlogScore,

        sensitiveBlocked,

        botsBlocked
    };


    const tiers = {

        strongCountry:
            strongCountry.length,

        possibleCountry:
            possibleCountry.length,

        weakCountry:
            weakCountry.length
    };


    // ========================================================
    // FINAL LOG
    // ========================================================

    console.log(
        `🐘 MASTODON DONE` +
        ` | country=${country}` +
        ` | page=${firstPage ? "FIRST" : "CONTINUE"}` +
        ` | attempted=${requestTags.length}` +
        ` | successful=${searchesSuccessful}` +
        ` | raw=${allStatuses.length}` +
        ` | unique=${uniqueStatuses.length}` +
        ` | video=${videoStatuses}` +
        ` | vlogPassed=${vlogPassed}` +
        ` | candidates=${candidates.length}` +
        ` | returned=${videos.length}` +
        ` | remembered=${seenForNextPage.length}` +
        ` | hasMore=${hasMore}` +
        ` | activeHashtags=${Object.keys(nextCursorMap).length}`
    );


    return {

        videos,
creatorSeeds,
        debug,

        tiers,

        nextCursor,

        hasMore
    };
}

// ============================================================
// BUILD / REFRESH WARM SOCIAL FEED
// ============================================================

async function buildWarmSocialFeed(
    countryCode
) {

    const normalizedCountry =
        cleanText(
            countryCode || "GLOBAL"
        ).toUpperCase();

    const country =
        normalizedCountry === "GLOBAL"
            ? "GLOBAL"
            : (
                /^[A-Z]{2}$/.test(
                    normalizedCountry
                )
                    ? normalizedCountry
                    : "GLOBAL"
            );


    // --------------------------------------------------------
    // Prevent duplicate refreshes for same country
    // --------------------------------------------------------

    const currentEntry =
        getWarmSocialCacheEntry(
            country
        );


    if (currentEntry?.refreshing) {

        console.log(
            `🔥 WARM CACHE REFRESH ALREADY RUNNING` +
            ` | country=${country}`
        );

        return currentEntry.refreshing;
    }


    const refreshPromise =
        (async () => {

            const startedAt =
                Date.now();


            console.log(
                `🔥 WARM CACHE BUILD START` +
                ` | country=${country}`
            );


            /*
             * Both providers run in parallel.
             *
             * IMPORTANT:
             * Warm cache always starts from a fresh provider page.
             * Android's normal pagination cursor is untouched.
             */
          const discoveryCursor =
    await loadWarmDiscoveryCursors(country);


const CITY_BATCH_SIZE = 2;

const cityBatch =
    country !== "GLOBAL"
        ? getCountryCityBatch(
            country,
            discoveryCursor.cityOffset,
            CITY_BATCH_SIZE
        )
        : {
            cities: [],
            nextOffset: 0,
            total: 0
        };

console.log(
    `🌍 CITY ROTATION REPORT` +
    ` | country=${country}` +
    ` | startOffset=${discoveryCursor.cityOffset}` +
    ` | selectedCities=${cityBatch.cities.length}` +
    ` | totalCities=${cityBatch.total}` +
    ` | nextOffset=${cityBatch.nextOffset}` +
    ` | estimatedCycles=${cityBatch.total > 0
        ? Math.ceil(cityBatch.total / CITY_BATCH_SIZE)
        : 0}`
);



console.log(
    `🌍 CITY DISCOVERY BATCH` +
    ` | country=${country}` +
    ` | offset=${discoveryCursor.cityOffset}` +
    ` | totalCities=${cityBatch.total}` +
    ` | selected=${cityBatch.cities.map(city => city.name).join(",")}`
);
            



const results =
    await Promise.allSettled([

        fetchBlueskyVlogs(
    country,
    40,
    discoveryCursor.bluesky,
    cityBatch,
            false
),

        fetchMastodonVlogs(
            country,
            40,
            discoveryCursor.mastodon,
            false
        )
    ]);


            // ------------------------------------------------
            // BLUESKY
            // ------------------------------------------------

            const blueskyResult =
                results[0].status ===
                "fulfilled"
                    ? results[0].value
                    : null;


            if (
                results[0].status ===
                "rejected"
            ) {

                console.log(
                    `⚠️ WARM BLUESKY FAILED` +
                    ` | country=${country}` +
                    ` | error=${
                        results[0].reason?.message ||
                        results[0].reason ||
                        "unknown"
                    }`
                );
            }


            // ------------------------------------------------
            // MASTODON
            // ------------------------------------------------

            const mastodonResult =
                results[1].status ===
                "fulfilled"
                    ? results[1].value
                    : null;

            
// ========================================================
// SCROLL-DRIVEN DISCOVERY
// Initial request fetches only the first provider page.
// Further pages will be fetched when the feed needs them.
// ========================================================

console.log(
    `📲 INITIAL PROVIDER PAGE` +
    ` | country=${country}` +
    ` | blueskyVideos=${blueskyResult?.videos?.length || 0}` +
    ` | mastodonVideos=${mastodonResult?.videos?.length || 0}` +
    ` | blueskyHasMore=${Boolean(blueskyResult?.hasMore)}` +
    ` | mastodonHasMore=${Boolean(mastodonResult?.hasMore)}`
);

const nextDiscoveryCursor = {
    ...discoveryCursor
};

// Advance Bluesky only when its request succeeded.
if (results[0].status === "fulfilled") {

    nextDiscoveryCursor.bluesky =
        blueskyResult?.hasMore &&
        blueskyResult?.nextCursor
            ? blueskyResult.nextCursor
            : null;

    nextDiscoveryCursor.cityOffset =
        Math.max(
            0,
            Math.floor(
                Number(
                    blueskyResult?.nextCityOffset ??
                    discoveryCursor.cityOffset
                ) || 0
            )
        );
}

// Advance Mastodon only when its request succeeded.
if (results[1].status === "fulfilled") {

    nextDiscoveryCursor.mastodon =
        mastodonResult?.hasMore &&
        mastodonResult?.nextCursor
            ? mastodonResult.nextCursor
            : null;
}

//             const blueskyCreatorSeeds = Array.isArray(
//     blueskyResult?.creatorSeeds
// )
//     ? blueskyResult.creatorSeeds
//     : [];

// const mastodonCreatorSeeds = Array.isArray(
//     mastodonResult?.creatorSeeds
// )
//     ? mastodonResult.creatorSeeds
//     : [];

// void recordDiscoveredCreators(
//     "bluesky",
//     country,
//     blueskyCreatorSeeds
// );

// void recordDiscoveredCreators(
//     "mastodon",
//     country,
//     mastodonCreatorSeeds
// );

await saveWarmDiscoveryCursors(
    country,
    nextDiscoveryCursor
);

console.log(
    `🔄 CONTINUOUS DISCOVERY CURSOR` +
    ` | country=${country}` +
    ` | blueskyNext=${Boolean(nextDiscoveryCursor.bluesky)}` +
    ` | mastodonNext=${Boolean(nextDiscoveryCursor.mastodon)}`
);
            


            if (
                results[1].status ===
                "rejected"
            ) {

                console.log(
                    `⚠️ WARM MASTODON FAILED` +
                    ` | country=${country}` +
                    ` | error=${
                        results[1].reason?.message ||
                        results[1].reason ||
                        "unknown"
                    }`
                );
            }


            const blueskyVideos =
                Array.isArray(
                    blueskyResult?.videos
                )
                    ? blueskyResult.videos
                    : [];


            const mastodonVideos =
                Array.isArray(
                    mastodonResult?.videos
                )
                    ? mastodonResult.videos
                    : [];
console.log(
    `📊 WARM PROVIDER REPORT` +
    ` | country=${country}` +
    ` | blueskyReturned=${blueskyVideos.length}` +
    ` | mastodonReturned=${mastodonVideos.length}` +
    ` | blueskyHasMore=${Boolean(blueskyResult?.hasMore)}` +
    ` | mastodonHasMore=${Boolean(mastodonResult?.hasMore)}` +
    ` | blueskyStatus=${results[0].status}` +
    ` | mastodonStatus=${results[1].status}`
);

            // ------------------------------------------------
            // NORMALIZE PROVIDER OUTPUT
            //
            // Existing API routes already expose uniqueId.
            // Internal fetch functions use id.
            //
            // Warm endpoint must expose the same shape Android
            // already understands.
            // ------------------------------------------------

            const normalizeVideo =
    (
        item,
        provider,
        sourceCountry = country
    ) => {

                    if (!item) {
                        return null;
                    }


                    const uniqueId =
                        cleanText(
                            item.uniqueId ||
                            item.id
                        );

        


                    const videoUrl =
                        cleanText(
                            item.videoUrl
                        );


                    if (
                        !uniqueId ||
                        !videoUrl
                    ) {
                        return null;
                    }

                    return {

                        uniqueId,

                        provider:
                            cleanText(
                                item.provider
                            ) ||
                            provider,
                        
                        videoUrl,


                        creatorCountry:
    cleanText(item.creatorCountry).toUpperCase() ||
    "UNKNOWN",

creatorCountryConfidence:
    safeNumber(item.creatorCountryConfidence),
                        
                        thumbnailUrl:
                            item.thumbnailUrl ||
                            null,

                        originalPostUrl:
                            item.originalPostUrl ||
                            null,

                        title:
                            item.title ??
                            item.caption ??
                            "",

                        description:
                            item.description ??
                            item.caption ??
                            "",

                       creatorId:
    item.creatorId ||
    "",

creatorHandle:
    item.creatorHandle ||
    "",

creatorName:
    item.creatorName ||
    "",

contentWarning:
    item.contentWarning ||
    "",

spoilerText:
    item.spoilerText ||
    "",

mediaDescription:
    item.mediaDescription ||
    "",

tags:
    Array.isArray(item.tags)
        ? item.tags
        : [],
   

sensitive:
    item.sensitive === true,

nsfw:
    item.nsfw === true,

isAdult:
    item.isAdult === true,
        

                        creatorAvatar:
                            item.creatorAvatar ||
                            null,

                        language:
                            item.language ||
                            null,

                        detectedCountry:
    item.detectedCountry ||
    (
        sourceCountry !== "GLOBAL" &&
        safeNumber(
            item.countryConfidence ??
            item.countryScore
        ) >= 60
            ? sourceCountry
            : null
    ),

                        views:
                            safeNumber(
                                item.views
                            ),

                        likes:
                            safeNumber(
                                item.likes
                            ),

                        comments:
                            safeNumber(
                                item.comments
                            ),

                        shares:
                            safeNumber(
                                item.shares
                            ),

                        publishedAt:
                            safeNumber(
                                item.publishedAt
                            ) ||
                            (
                                item.indexedAt
                                    ? (
                                        Date.parse(
                                            item.indexedAt
                                        ) || 0
                                    )
                                    : 0
                            ),

                        countryConfidence:
                            safeNumber(
                                item.countryConfidence ??
                                item.countryScore
                            ),

                        vlogScore:
                            safeNumber(
                                item.vlogScore
                            ),

                        engagementScore:
                            safeNumber(
                                item.engagementScore
                            )
                    };
                };


            const combined = [

                ...blueskyVideos
                    .map(
                        item =>
                            normalizeVideo(
                                item,
                                "bluesky"
                            )
                    ),

                ...mastodonVideos
                    .map(
                        item =>
                            normalizeVideo(
                                item,
                                "mastodon"
                            )
                    )

            ].filter(Boolean);



// --------------------------------------------------------
// SAVE DISCOVERED CREATORS TO FIRESTORE REGISTRY
// --------------------------------------------------------

// Bluesky creators
const registryEligibleVideos = combined.filter(item =>
                isSafeSocialVideo(item) &&
                (
                    country === "GLOBAL" ||
                    safeNumber(item.creatorCountryConfidence) >= 50 ||
                    safeNumber(item.countryConfidence) >= 30
                )
            );

            // Bluesky creators
            void recordDiscoveredCreators(
                "bluesky",
                country,
                registryEligibleVideos.filter(
                    item =>
                        cleanText(item.provider).toLowerCase() === "bluesky"
                )
            );

            // Mastodon creators
            void recordDiscoveredCreators(
                "mastodon",
                country,
                registryEligibleVideos.filter(
                    item =>
                        cleanText(item.provider).toLowerCase() === "mastodon"
                )
            );

            
            // ------------------------------------------------
            // REMOVE DUPLICATES
            // ------------------------------------------------

            const unique =
                new Map();


            for (
                const item
                of combined
            ) {

                const key =
                    cleanText(
                        item.uniqueId
                    ) ||
                    cleanText(
                        item.videoUrl
                    );


                if (
                    key &&
                    !unique.has(key)
                ) {

                    unique.set(
                        key,
                        item
                    );
                }
            }


            

            // ====================================================
            // COUNTRY FIRST + GLOBAL FALLBACK
            // ====================================================

            // Local country videos
            const allUniqueVideos =
                Array.from(
                    unique.values()
                );


            // Creator identity
            const getCreatorKey = item => {

                const provider =
                    cleanText(
                        item?.provider
                    ).toLowerCase();

                const creator =
                    cleanText(
                        item?.creatorId ||
                        item?.authorDid ||
                        item?.creatorHandle ||
                        item?.creatorName ||
                        item?.username
                    ).toLowerCase();

                return creator
                    ? `${provider}:${creator}`
                    : "";
            };


            // ====================================================
// PATCH 3 — VERIFIED LOCAL CREATOR DIVERSITY
// ====================================================

function evaluateCreatorVlogProfile(creatorItems = []) {
                const safeItems = Array.isArray(creatorItems)
                    ? creatorItems.filter(isSafeSocialVideo)
                    : [];

                if (safeItems.length === 0) {
                    return {
                        isGenuineVlogger: false,
                        creatorVlogScore: 0,
                        videoCount: 0
                    };
                }

                const totalVlogScore = safeItems.reduce(
                    (sum, item) => sum + safeNumber(item.vlogScore),
                    0
                );
                const avgVlogScore = totalVlogScore / safeItems.length;
                const maxVlogScore = Math.max(
                    ...safeItems.map(item => safeNumber(item.vlogScore))
                );
                const strongVlogPosts = safeItems.filter(
                    item => safeNumber(item.vlogScore) >= 35
                ).length;

                const creatorVlogScore = Math.min(
                    100,
                    Math.round(
                        avgVlogScore * 0.55 +
                        maxVlogScore * 0.35 +
                        Math.min(strongVlogPosts * 10, 20)
                    )
                );

                const isGenuineVlogger =
                    creatorVlogScore >= 32 ||
                    strongVlogPosts >= 1 ||
                    (safeItems.length >= 2 && avgVlogScore >= 25);

                return {
                    isGenuineVlogger,
                    creatorVlogScore,
                    videoCount: safeItems.length
                };
            }

            const creatorBucketMap = new Map();

            for (const item of allUniqueVideos) {
                if (!isSafeSocialVideo(item)) continue;

                const key = getCreatorKey(item);
                if (!key) continue;

                if (!creatorBucketMap.has(key)) {
                    creatorBucketMap.set(key, []);
                }
                creatorBucketMap.get(key).push(item);
            }

            const verifiedLocalGroups = [];
            const possibleLocalGroups = [];
            const fallbackGlobalGroups = [];

            for (const [, items] of creatorBucketMap.entries()) {
                const profileEval = evaluateCreatorVlogProfile(items);
                const taggedItems = items.map(item => ({
                    ...item,
                    creatorVlogScore: profileEval.creatorVlogScore,
                    isGenuineVlogger: profileEval.isGenuineVlogger
                }));

                const isVerifiedLocal =
                    country !== "GLOBAL" &&
                    taggedItems.some(
                        item =>
                            (
                                cleanText(item.creatorCountry).toUpperCase() === country &&
                                safeNumber(item.creatorCountryConfidence) >= 70
                            ) ||
                            safeNumber(item.countryConfidence) >= 60
                    );

                const isPossibleLocal =
                    country !== "GLOBAL" &&
                    !isVerifiedLocal &&
                    taggedItems.some(
                        item =>
                            cleanText(item.detectedCountry).toUpperCase() === country ||
                            safeNumber(item.countryConfidence) >= 30
                    );

                if (country === "GLOBAL" || isVerifiedLocal) {
                    verifiedLocalGroups.push(taggedItems);
                } else if (isPossibleLocal) {
                    possibleLocalGroups.push(taggedItems);
                } else {
                    fallbackGlobalGroups.push(taggedItems);
                }
            }

            function collectRoundRobin(groups, maxItems, maxPerCreator = 2) {
                const collected = [];
                const perCreator = new Map();
                let round = 0;

                while (collected.length < maxItems) {
                    let addedInRound = false;

                    for (const group of groups) {
                        const item = group[round];
                        if (!item) continue;

                        const cKey = getCreatorKey(item) || cleanText(item.uniqueId);
                        const currentCount = perCreator.get(cKey) || 0;
                        if (currentCount >= maxPerCreator) continue;

                        collected.push(item);
                        perCreator.set(cKey, currentCount + 1);
                        addedInRound = true;

                        if (collected.length >= maxItems) break;
                    }

                    if (!addedInRound) break;
                    round++;
                }

                return collected;
            }

            const primaryLocalVideos = collectRoundRobin(
                verifiedLocalGroups,
                WARM_SOCIAL_CACHE_LIMIT,
                2
            );

            const secondaryLocalVideos = collectRoundRobin(
                possibleLocalGroups,
                Math.max(0, WARM_SOCIAL_CACHE_LIMIT - primaryLocalVideos.length),
                2
            );

            const localVideos = [
                ...primaryLocalVideos,
                ...secondaryLocalVideos
            ].slice(0, WARM_SOCIAL_CACHE_LIMIT);

            const neededFallback = Math.max(
                0,
                WARM_SOCIAL_CACHE_LIMIT - localVideos.length
            );

                        const globalVideos = [];


            console.log(
                `🌍 SMART COUNTRY + FALLBACK` +
                ` | country=${country}` +
                ` | verifiedGroups=${verifiedLocalGroups.length}` +
                ` | possibleGroups=${possibleLocalGroups.length}` +
                ` | localVideos=${localVideos.length}` +
                ` | globalFallbackVideos=${globalVideos.length}`
            );

                // ====================================================
// FINAL FEED: LOCAL FIRST, GLOBAL AFTER
// MAX 2 VIDEOS PER CREATOR ACROSS ENTIRE FEED
// ====================================================

const combinedCandidates = [
    ...localVideos,
    ...globalVideos
];

const videos = [];

const creatorVideoCounts = new Map();
const seenVideoIds = new Set();

const MAX_VIDEOS_PER_CREATOR = 2;

// PASS 1: First video from as many unique creators as possible.
// PASS 2: Only then allow a second video from existing creators.

for (const passLimit of [1, MAX_VIDEOS_PER_CREATOR]) {

    for (const item of combinedCandidates) {

        if (videos.length >= WARM_SOCIAL_CACHE_LIMIT) {
            break;
        }

        const creatorKey =
            getCreatorKey(item) ||
            cleanText(item.uniqueId);

        const videoId =
            cleanText(item.uniqueId) ||
            cleanText(item.videoUrl);

        if (!creatorKey || !videoId) {
            continue;
        }

        if (seenVideoIds.has(videoId)) {
            continue;
        }

        const creatorCount =
            creatorVideoCounts.get(creatorKey) || 0;

        if (creatorCount >= passLimit) {
            continue;
        }

        videos.push(item);

        seenVideoIds.add(videoId);

        creatorVideoCounts.set(
            creatorKey,
            creatorCount + 1
        );
    }

    if (videos.length >= WARM_SOCIAL_CACHE_LIMIT) {
        break;
    }
}


const creatorCount =
    new Set(
        videos
            .map(item => getCreatorKey(item))
            .filter(Boolean)
    ).size;


            const CREATOR_TARGET = 25;

console.log(
    `🎯 UNIQUE CREATOR TARGET` +
    ` | country=${country}` +
    ` | target=${CREATOR_TARGET}` +
    ` | actual=${creatorCount}` +
    ` | shortfall=${Math.max(0, CREATOR_TARGET - creatorCount)}` +
    ` | videos=${videos.length}`
);

const verifiedLocalCount =
    country === "GLOBAL"
        ? 0
        : videos.filter(item =>
            (
    (
        cleanText(item.creatorCountry).toUpperCase() === country &&
        safeNumber(item.creatorCountryConfidence) >= 70
    ) ||
    safeNumber(item.countryConfidence) >= 60
)
        ).length;

const actualLocalPercentage =
    videos.length > 0
        ? Math.round(
            (verifiedLocalCount / videos.length) * 100
        )
        : 0;

console.log(
    `🎭 FINAL COUNTRY FEED` +
    ` | country=${country}` +
    ` | candidates=${combinedCandidates.length}` +
    ` | localCandidates=${localVideos.length}` +
    ` | globalCandidates=${globalVideos.length}` +
    ` | creators=${creatorCount}` +
    ` | final=${videos.length}` +
    ` | maxPerCreator=${MAX_VIDEOS_PER_CREATOR}`
);

console.log(
    `🎯 COUNTRY FEED TARGET` +
    ` | country=${country}` +
    ` | target=70%` +
    ` | verifiedLocal=${verifiedLocalCount}/${videos.length}` +
    ` | actual=${actualLocalPercentage}%` +
    ` | verifiedCreators=${
        new Set(
            videos
                .filter(item =>
                   (
    (
        cleanText(item.creatorCountry).toUpperCase() === country &&
        safeNumber(item.creatorCountryConfidence) >= 70
    ) ||
    safeNumber(item.countryConfidence) >= 60
)
                )
                .map(item =>
                    getCreatorKey(item) ||
                    cleanText(item.uniqueId)
                )
        ).size
    }`
);




            // ------------------------------------------------
            // SAVE ONLY IF WE ACTUALLY FOUND CONTENT
            // ------------------------------------------------

            if (
                videos.length > 0
            ) {

                saveWarmSocialCache(
                    country,
                    videos
                );
            }


            console.log(
                `🔥 WARM CACHE BUILD DONE` +
                ` | country=${country}` +
                ` | bluesky=${blueskyVideos.length}` +
                ` | mastodon=${mastodonVideos.length}` +
                ` | combined=${combined.length}` +
                ` | final=${videos.length}` +
                ` | timeMs=${
                    Date.now() - startedAt
                }`
            );


 return videos;
})();


    /*
     * Save running promise so multiple users hitting the
     * endpoint simultaneously do not start duplicate searches.
     */
    warmSocialCache.set(
        country,
        {
            videos:
                Array.isArray(
                    currentEntry?.videos
                )
                    ? currentEntry.videos
                    : [],

            updatedAt:
                Number(
                    currentEntry?.updatedAt ||
                    0
                ),

            refreshing:
                refreshPromise
        }
    );


    try {

        return await refreshPromise;

    } finally {

        /*
         * IMPORTANT:
         * saveWarmSocialCache() may already have replaced
         * the entry while the refresh was running.
         *
         * Only clear "refreshing"; keep videos + updatedAt.
         */
        const latestEntry =
            getWarmSocialCacheEntry(
                country
            );


        if (latestEntry) {

            warmSocialCache.set(
                country,
                {
                    videos:
                        Array.isArray(
                            latestEntry.videos
                        )
                            ? latestEntry.videos
                            : [],

                    updatedAt:
                        Number(
                            latestEntry.updatedAt ||
                            0
                        ),

                    refreshing:
                        null
                }
            );
        }
    }
}

// ============================================================
// HTTP SERVER
// ============================================================

const server =
    http.createServer(
        async (
            req,
            res
        ) => {

            const startedAt =
                Date.now();


            try {

                const requestUrl =
                    new URL(
                        req.url,
                        `http://${req.headers.host || "localhost"}`
                    );


                const pathname =
                    requestUrl.pathname;


                // =================================================
                // CORS PREFLIGHT
                // =================================================

                if (
                    req.method ===
                    "OPTIONS"
                ) {

                    res.writeHead(
                        204,
                        {
                            "Access-Control-Allow-Origin":
                                "*",

                            "Access-Control-Allow-Methods":
                                "GET,POST, OPTIONS",

                            "Access-Control-Allow-Headers":
                                "Content-Type, Authorization",

                            "Access-Control-Max-Age":
                                "86400"
                        }
                    );

                    res.end();

                    return;
                }


                // =================================================
                // HOME
                // =================================================

                if (
                    req.method ===
                        "GET" &&
                    pathname ===
                        "/"
                ) {

                    sendJson(
                        res,
                        200,
                        {

                            status:
                                "ok",

                            service:
                                "Vlogger Social Video API",

                            providers: [
                                "bluesky",
                                "mastodon"
                            ],

                            endpoints: {

                                health:
                                    "/health",

                                bluesky:
                                    "/api/bluesky/vlogs?country=IN&limit=10",

                                mastodon:
                                    "/api/mastodon/vlogs?country=IN&limit=10",
                                blueskyfeed:
                                    "/test/bluesky-video-feed"
                            }
                        }
                    );

                    return;
                }


                // =================================================
                // HEALTH
                // =================================================

                
if (
    (
        req.method === "GET" ||
        req.method === "HEAD"
    ) &&
    pathname === "/health"
) {
 

                    sendJson(
                        res,
                        200,
                        {
    status:
        "ok",

    service:
        "vlogger-social-api",

    blueskyMode:
        "public",

    mastodonConfigured:
        Boolean(
            MASTODON_ACCESS_TOKEN
        ),

    timestamp:
        new Date()
            .toISOString()
}
                    );

                    return;
                }


                // ============================================================
// 🔔 SECURE FCM NOTIFICATION API
// ============================================================

if (
    req.method === "POST" &&
    pathname === "/api/notifications/send"
) {

    // --------------------------------------------------------
    // 1. Firebase Admin must be ready
    // --------------------------------------------------------

    if (!firebaseAdminReady) {

        console.error(
            "❌ NOTIFICATION API | Firebase Admin not ready"
        );

        sendJson(
            res,
            503,
            {
                status: "error",
                error: "Notification service unavailable"
            }
        );

        return;
    }


    // --------------------------------------------------------
    // 2. Read Firebase ID token
    // --------------------------------------------------------

    const authorization =
        cleanText(
            req.headers.authorization
        );

    if (
        !authorization ||
        !authorization.startsWith("Bearer ")
    ) {

        sendJson(
            res,
            401,
            {
                status: "error",
                error: "Authentication required"
            }
        );

        return;
    }


    const idToken =
        authorization
            .substring(7)
            .trim();

    if (!idToken) {

        sendJson(
            res,
            401,
            {
                status: "error",
                error: "Authentication required"
            }
        );

        return;
    }


    // --------------------------------------------------------
    // 3. Verify caller with Firebase Auth
    // --------------------------------------------------------

    let decodedToken;

    try {

        decodedToken =
            await admin
                .auth()
                .verifyIdToken(idToken);

    } catch (error) {

        console.log(
            "⚠️ NOTIFICATION AUTH REJECTED",
            error?.code || error?.message || "invalid_token"
        );

        sendJson(
            res,
            401,
            {
                status: "error",
                error: "Invalid authentication"
            }
        );

        return;
    }


    const senderUserId =
        cleanText(
            decodedToken?.uid
        );

    if (!senderUserId) {

        sendJson(
            res,
            401,
            {
                status: "error",
                error: "Invalid authentication"
            }
        );

        return;
    }


    // --------------------------------------------------------
    // 4. Read JSON
    // --------------------------------------------------------

    let body;

    try {

        body =
            await readJsonBody(req);

    } catch (error) {

        const tooLarge =
            error?.message ===
            "REQUEST_BODY_TOO_LARGE";

        sendJson(
            res,
            tooLarge ? 413 : 400,
            {
                status: "error",
                error: tooLarge
                    ? "Request body too large"
                    : "Invalid JSON"
            }
        );

        return;
    }


    // --------------------------------------------------------
    // 5. Validate notification
    // --------------------------------------------------------

    const receiverToken =
        cleanText(
            body?.receiverToken
        );

    const title =
        cleanText(
            body?.title
        ).slice(0, 120);

    const notificationBody =
        cleanText(
            body?.message
        ).slice(0, 500);

    const type =
        cleanText(
            body?.type
        )
            .toLowerCase()
            .slice(0, 80);

    const postId =
        cleanText(
            body?.postId
        ).slice(0, 200);

    const contentType =
        cleanText(
            body?.contentType
        )
            .toLowerCase()
            .slice(0, 50);


    if (!receiverToken) {

        sendJson(
            res,
            400,
            {
                status: "error",
                error: "receiverToken is required"
            }
        );

        return;
    }


    if (!title || !notificationBody) {

        sendJson(
            res,
            400,
            {
                status: "error",
                error: "title and message are required"
            }
        );

        return;
    }


    const allowedTypes = new Set([
    "like",
    "likes",
    "comment",
    "comments",
    "follow",
    "followed",
    "review",
    "chat",
    "chats"
]);


    if (!allowedTypes.has(type)) {

        sendJson(
            res,
            400,
            {
                status: "error",
                error: "Unsupported notification type"
            }
        );

        return;
    }


    // Like/comment/review require a post.
    if (
        (
            type === "like" ||
            type === "likes" ||
            type === "comment" ||
            type === "comments" ||
            type === "review"
        ) &&
        !postId
    ) {

        sendJson(
            res,
            400,
            {
                status: "error",
                error: "postId is required for this notification type"
            }
        );

        return;
    }


    // --------------------------------------------------------
    // 6. Build FCM data
    //
    // SECURITY:
    // visitedUserId is NOT accepted from Android.
    // Authenticated Firebase UID becomes the actor UID.
    // --------------------------------------------------------

    const notificationData = {
        type: type,
        visitedUserId: senderUserId
    };


    if (postId) {
        notificationData.postId =
            postId;
    }


    if (contentType) {
        notificationData.contentType =
            contentType;
    }


    try {

        // ----------------------------------------------------
        // IMPORTANT:
        //
        // For now preserve current notification + data
        // behaviour.
        //
        // Step 20 can later move this to data-only after
        // background/killed-state testing.
        // ----------------------------------------------------

        const fcmMessage = {

            token:
                receiverToken,

            notification: {
                title:
                    title,

                body:
                    notificationBody
            },

            data:
                notificationData,

            android: {

                priority:
                    "high",

                ttl:
                    24 * 60 * 60 * 1000
            }
        };


        const messageId =
            await admin
                .messaging()
                .send(fcmMessage);


        console.log(
            `🔔 NOTIFICATION SENT` +
            ` | sender=${senderUserId}` +
            ` | type=${type}` +
            ` | post=${postId || "NONE"}`
        );


        sendJson(
            res,
            200,
            {
                status:
                    "success",

                sent:
                    true,

                messageId:
                    messageId
            }
        );


        return;

    } catch (error) {

        console.error(
            "❌ NOTIFICATION SEND FAILED |",
            error?.code ||
            error?.message ||
            error
        );


        sendJson(
            res,
            502,
            {
                status:
                    "error",

                sent:
                    false,

                error:
                    "Notification delivery failed"
            }
        );


        return;
    }
}
                
                
                // =================================================
// TEST BLUESKY VIDEO FEED
// =================================================

if (
    req.method === "GET" &&
    pathname === "/test/bluesky-video-feed"
) {

    console.log(
        "🧪 TESTING BLUESKY VIDEO FEED"
    );


    const result =
        await fetchBlueskyVideoFeed(
            null,
            20
        );


    sendJson(
        res,
        200,
        {
            status:
                "success",

            received:
                result.posts.length,

            hasMore:
                result.hasMore,

            cursor:
                result.cursor,

            videos:
    result.posts
        .filter(post => {
            const moderationText = [
                post?.record?.text,
                post?.author?.displayName,
                post?.author?.handle,
                post?.author?.did,

                ...(Array.isArray(post?.labels)
                    ? post.labels.map(label => label?.val || "")
                    : []),

                ...(Array.isArray(post?.author?.labels)
                    ? post.author.labels.map(label => label?.val || "")
                    : [])
            ].filter(Boolean).join(" ");

            return (
                !isBlockedCreatorIdentity(
                    post?.author?.displayName,
                    post?.author?.handle,
                    post?.author?.did
                ) &&
                !isAdultContent(moderationText) &&
                !containsBlockedContent(post?.record?.text || "")
            );
        })
        .map(
            post => ({
                uri:
                    post?.uri || null,

                creator:
                    post?.author?.handle || null,

                text:
                    post?.record?.text || "",

                hasPlayableVideo:
                    Boolean(
                        extractVideo(post)
                    )
            })
        )
        }
    );


    return;
}

                // ============================================================
// WARM SOCIAL FEED
// ============================================================

if (
    req.method === "GET" &&
    pathname === "/api/social/warm"
) {

    const rawCountry =
        cleanText(
            requestUrl
                .searchParams
                .get("country")
        );


    const normalizedCountry =
        cleanText(
            rawCountry
        ).toUpperCase();


    const country =
        normalizedCountry === "GLOBAL"
            ? "GLOBAL"
            : (
                /^[A-Z]{2}$/.test(
                    normalizedCountry
                )
                    ? normalizedCountry
                    : "GLOBAL"
            );


    const requestedLimit =
        Math.min(
            Math.max(
                Number(
                    requestUrl
                        .searchParams
                        .get("limit")
                ) || 40,
                1
            ),
            120
        );

    const requestedOffset =
    Math.min(
        Math.max(
            Number(
                requestUrl
                    .searchParams
                    .get("offset")
            ) || 0,
            0
        ),
        600
    );


        console.log(
        `🔥 API WARM SOCIAL` +
        ` | country=${country}` +
        ` | limit=${requestedLimit}` +
        ` | offset=${requestedOffset}`
    );


    const cacheEntry =
        getWarmSocialCacheEntry(
            country
        );

                    // ============================================================
                // YOUTUBE-STYLE PAGINATED FEED (V2)
                // GET /api/feed/v2?country=IN&limit=15&cursor=<publishedAtMs>
                // ============================================================

                

    // ========================================================
    // CASE 1: FRESH CACHE
    // ========================================================

    if (
        isWarmSocialCacheFresh(
            cacheEntry
        )
    ) {


        const currentSafeCount =
    (Array.isArray(cacheEntry?.videos)
        ? cacheEntry.videos
        : []
    ).filter(isSafeSocialVideo).length;

// Current cache exhausted: fetch next provider pages.
if (requestedOffset >= currentSafeCount) {

    console.log(
        `📲 SCROLL NEXT PAGE REQUEST` +
        ` | country=${country}` +
        ` | offset=${requestedOffset}` +
        ` | cached=${currentSafeCount}`
    );

    try {
        await buildWarmSocialFeed(country);
    } catch (error) {
        console.log(
            `⚠️ SCROLL DISCOVERY FAILED` +
            ` | country=${country}` +
            ` | error=${error?.message || error}`
        );
    }

    const refreshedEntry =
        getWarmSocialCacheEntry(country);

    const refreshedVideos =
        (Array.isArray(refreshedEntry?.videos)
            ? refreshedEntry.videos
            : []
        ).filter(isSafeSocialVideo);

    const pageVideos =
        refreshedVideos.slice(
            requestedOffset,
            requestedOffset + requestedLimit
        );

    const nextOffset =
        requestedOffset + pageVideos.length;

    const hasMore =
        nextOffset < refreshedVideos.length;

    sendJson(res, 200, {
        status: "success",
        source: "scroll_discovery",
        cacheState: "refreshed",
        country,
        requested: requestedLimit,
        returned: pageVideos.length,
        offset: requestedOffset,
        nextOffset: hasMore ? nextOffset : null,
        hasMore,
        timeMs: Date.now() - startedAt,
        videos: pageVideos
    });

    return;
}
        
       const safeVideos =
    (Array.isArray(cacheEntry?.videos)
        ? cacheEntry.videos
        : [])
        .filter(isSafeSocialVideo);

const videos =
    safeVideos.slice(
        requestedOffset,
        requestedOffset + requestedLimit
    );

const hasMore =
    requestedOffset + videos.length <
    safeVideos.length;

const nextOffset =
    hasMore
        ? requestedOffset + videos.length
        : null;


                console.log(
            `⚡ WARM CACHE HIT` +
            ` | country=${country}` +
            ` | totalSafe=${safeVideos.length}` +
            ` | offset=${requestedOffset}` +
            ` | returned=${videos.length}` +
            ` | nextOffset=${nextOffset}` +
            ` | hasMore=${hasMore}`
        );


        sendJson(
            res,
            200,
            {
                status:
                    "success",

                source:
                    "warm_cache",

                cacheState:
                    "fresh",

                country,

                requested:
                    requestedLimit,

                returned:
                    videos.length,
                offset:
    requestedOffset,

nextOffset:
    nextOffset,

hasMore:
    hasMore,

                timeMs:
                    Date.now() -
                    startedAt,

                videos
            }
        );


        return;
    }

    

    // ========================================================
    // CASE 2: STALE BUT USABLE
    //
    // Return immediately.
    // Refresh in background.
    // ========================================================

    if (
        isWarmSocialCacheUsable(
            cacheEntry
        )
    ) {

    const safeVideos =
    (Array.isArray(cacheEntry?.videos)
        ? cacheEntry.videos
        : [])
        .filter(isSafeSocialVideo);

const videos =
    safeVideos.slice(
        requestedOffset,
        requestedOffset + requestedLimit
    );

const hasMore =
    requestedOffset + videos.length <
    safeVideos.length;

const nextOffset =
    hasMore
        ? requestedOffset + videos.length
        : null;


    console.log(
            `♻️ WARM STALE HIT` +
            ` | country=${country}` +
            ` | totalSafe=${safeVideos.length}` +
            ` | offset=${requestedOffset}` +
            ` | returned=${videos.length}` +
            ` | nextOffset=${nextOffset}` +
            ` | hasMore=${hasMore}` +
            ` | backgroundRefresh=true`
        );


        /*
         * DO NOT await.
         *
         * User receives stale-but-valid content immediately.
         */
        buildWarmSocialFeed(
            country
        ).catch(
            error => {

                console.log(
                    `⚠️ BACKGROUND WARM REFRESH FAILED` +
                    ` | country=${country}` +
                    ` | error=${error?.message || error}`
                );
            }
        );


        sendJson(
            res,
            200,
            {
                status:
                    "success",

                source:
                    "warm_cache",

                cacheState:
                    "stale",

                country,

                requested:
                    requestedLimit,

                returned:
                    videos.length,
                offset:
    requestedOffset,

nextOffset:
    nextOffset,

hasMore:
    hasMore,

                timeMs:
                    Date.now() -
                    startedAt,

                videos
            }
        );


        return;
    }


    // ========================================================
    // CASE 3: NO CACHE
    //
    // First request must build it.
    // ========================================================

    console.log(
        `🧊 WARM CACHE MISS` +
        ` | country=${country}`
    );


    let builtVideos = [];


    try {

        builtVideos =
            await buildWarmSocialFeed(
                country
            );

    } catch (error) {

        console.log(
            `❌ WARM CACHE BUILD FAILED` +
            ` | country=${country}` +
            ` | error=${error?.message || error}`
        );
    }


    // ========================================================
    // COUNTRY CACHE STILL EMPTY?
    // TRY EXISTING GLOBAL CACHE.
    // ========================================================


        // ========================================================
    // STRICT COUNTRY MODE
    // Never use GLOBAL cache for a country-specific request.
    // If this country has no eligible videos, return empty.
    // ========================================================

   
   const safeVideos =
    (Array.isArray(builtVideos)
        ? builtVideos
        : [])
        .filter(isSafeSocialVideo);

const videos =
    safeVideos.slice(
        requestedOffset,
        requestedOffset + requestedLimit
    );

const hasMore =
    requestedOffset + videos.length <
    safeVideos.length;

const nextOffset =
    hasMore
        ? requestedOffset + videos.length
        : null;

    console.log(
        `🧊 WARM LIVE BUILD RESULT` +
        ` | country=${country}` +
        ` | totalSafe=${safeVideos.length}` +
        ` | offset=${requestedOffset}` +
        ` | returned=${videos.length}` +
        ` | nextOffset=${nextOffset}` +
        ` | hasMore=${hasMore}`
    );
    
    sendJson(
        res,
        200,
        {
            status:
                "success",

            source:
                "live_build",

            cacheState:
                videos.length > 0
                    ? "built"
                    : "empty",

            country,

            requested:
                requestedLimit,

            returned:
                videos.length,
            offset:
    requestedOffset,

nextOffset:
    nextOffset,

hasMore:
    hasMore,

            timeMs:
                Date.now() -
                startedAt,

            videos
        }
    );


    return;
}

if (req.method === "GET" && pathname === "/api/feed/v2") {
    const rawCountry = cleanText(
        requestUrl.searchParams.get("country")
    ).toUpperCase();

    if (!/^[A-Z]{2}$/.test(rawCountry)) {
        sendJson(res, 400, {
            status: "error",
            error: "Valid 2-letter ISO country code is required"
        });
        return;
    }

    const country = rawCountry;
    markCountryActive(country);

    const limit = Math.min(
        Math.max(Number(requestUrl.searchParams.get("limit")) || 15, 1),
        30
    );

    const rawCursor = Number(requestUrl.searchParams.get("cursor"));
    const cursor =
        Number.isFinite(rawCursor) && rawCursor > 0 ? rawCursor : null;

        const excludeIds = new Set(
        cleanText(requestUrl.searchParams.get("excludeIds") || "")
            .split(",")
            .map(id => cleanText(id))
            .filter(Boolean)
            .slice(0, 60)
    );


      const queryCatalogByCountry = async (targetCountry, maxDocs) => {
        const unique = new Map();

        const addCandidate = item => {
            if (!isSafeSocialVideo(item) || !isStrictCountryMatch(targetCountry, item)) {
                return;
            }
            const id =
                cleanText(item?.uniqueId || item?.id) ||
                cleanText(item?.videoUrl);
            if (!id || unique.has(id)) return;
            if (excludeIds.has(id)) return;


            const ts = safeNumber(item?.publishedAt);
            if (cursor !== null && ts > cursor) return;

            unique.set(id, item);
        };

        for (const item of indexedCatalogMemory.get(targetCountry) || []) {
            addCandidate(item);
        }
        for (const item of getWarmSocialCacheEntry(targetCountry)?.videos || []) {
            addCandidate(item);
        }

        if (unique.size < maxDocs && pgPool) {
            try {
                const sql = cursor !== null
                    ? `
                        SELECT payload
                        FROM indexed_videos
                        WHERE country = $1 AND published_at <= $2
                        ORDER BY published_at DESC
                        LIMIT $3
                      `
                    : `
                        SELECT payload
                        FROM indexed_videos
                        WHERE country = $1
                        ORDER BY published_at DESC
                        LIMIT $2
                      `;
                const params = cursor !== null
                    ? [targetCountry, cursor, maxDocs * 2]
                    : [targetCountry, maxDocs * 2];

                const { rows } = await pgPool.query(sql, params);
                const fromPg = [];
                for (const row of rows) {
                    if (row?.payload) {
                        fromPg.push(row.payload);
                        addCandidate(row.payload);
                    }
                }

                if (fromPg.length > 0 && cursor === null) {
                    saveCatalogMemory(targetCountry, fromPg);
                }
            } catch (error) {
                console.log(
                    `⚠️ FEED V2 POSTGRES READ ERROR | country=${targetCountry} |`,
                    error?.message || error
                );
            }
        }

        return Array.from(unique.values())
            .sort((a, b) => safeNumber(b?.publishedAt) - safeNumber(a?.publishedAt))
            .slice(0, maxDocs);
    };


    let items = await queryCatalogByCountry(country, limit * 3);

    if (items.length < limit) {
        triggerPriorityCatalogIndex(country);
    }

        const presented = presentCatalogVideos(items, limit);
    const oldestPublishedAt = presented.length > 0
        ? presented.reduce((min, item) => {
            const ts = safeNumber(item?.publishedAt);
            if (ts <= 0) return min;
            return min === null ? ts : Math.min(min, ts);
        }, null)
        : null;

    const remainingOlder = oldestPublishedAt !== null
        ? items.some(item => {
            const ts = safeNumber(item?.publishedAt);
            return ts > 0 && ts < oldestPublishedAt;
        })
        : false;

    const hasMore =
        oldestPublishedAt !== null &&
        (remainingOlder || items.length >= limit);




    sendJson(res, 200, {
        status: "success",
        source: "indexed_feed_v2",
        country,
        servedCountry: country,
        warming: items.length === 0,
        retryAfterMs: items.length === 0 ? 3000 : null,
        requested: limit,
        returned: presented.length,
        nextCursor: hasMore ? oldestPublishedAt : null,
         boundaryIds: hasMore
            ? presented
                .filter(item => safeNumber(item?.publishedAt) === oldestPublishedAt)
                .map(item => cleanText(item?.uniqueId || item?.id))
                .filter(Boolean)
            : [],
        hasMore,
        timeMs: Date.now() - startedAt,
        videos: presented
    });

    return;
}



                
                // =================================================
                // BLUESKY VLOGS
                // =================================================

                if (
                    req.method ===
                        "GET" &&
                    pathname ===
                        "/api/bluesky/vlogs"
                ) {

                    /*
                     * IMPORTANT:
                     *
                     * IN sirf example URL me hai.
                     * Actual Android country dynamic
                     * query parameter se aata hai.
                     */

                    const rawCountry =
                        cleanText(
                            requestUrl
                                .searchParams
                                .get(
                                    "country"
                                )
                        );


                   const normalizedCountry =
    cleanText(rawCountry)
        .toUpperCase();

const country =
    normalizedCountry === "GLOBAL"
        ? "GLOBAL"
        : (
            /^[A-Z]{2}$/.test(normalizedCountry)
                ? normalizedCountry
                : "GLOBAL"
        );

                    const requestedLimit =
                        Math.min(
                            Math.max(
                                Number(
                                    requestUrl
                                        .searchParams
                                        .get(
                                            "limit"
                                        )
                                ) || 10,
                                1
                            ),
                            MAX_OUTPUT_LIMIT
                        );

                    const cursor =
    cleanText(
        requestUrl
            .searchParams
            .get(
                "cursor"
            )
    ) || null;


                    console.log(
                        `🦋 API BLUESKY` +
                        ` | country=${country}` +
                        ` | limit=${requestedLimit}`
                    );


                    const result =
    await fetchBlueskyVlogs(
        country,
        requestedLimit,
        cursor
    );


                    sendJson(
    res,
    200,
    {

        status:
            "success",

        provider:
            "bluesky",

        country,

        requested:
            requestedLimit,

        returned:
            result.videos.length,

        timeMs:
            Date.now() -
            startedAt,

        debug:
            result.debug,

        tiers:
            result.tiers,

        // =============================================
        // PAGINATION
        // =============================================

        nextCursor:
            result.nextCursor,

        hasMore:
            result.hasMore,

        // =============================================
        // VIDEOS
        // =============================================

        videos:
            result.videos
                .map(
                    item => ({

                        uniqueId:
                            item.id,

                        provider:
                            "bluesky",

                        videoUrl:
                            item.videoUrl,

                        thumbnailUrl:
                            item.thumbnailUrl,

                        originalPostUrl:
                            item.originalPostUrl,

                        title:
                            item.caption,

                        description:
                            item.caption,

                        creatorId:
                            item.creatorId,

                        creatorName:
                            item.creatorName,
                        
                        creatorHandle:
                            item.creatorHandle,

                        creatorAvatar:
                            item.creatorAvatar,

                        language:
                            item.language,

                        detectedCountry:
                            item.countryScore >= 60
                                ? country
                                : null,

                        views:
                            0,

                        likes:
                            item.likes,

                        comments:
                            item.comments,

                        shares:
                            item.shares,

                        publishedAt:
                            item.indexedAt
                                ? (
                                    Date.parse(
                                        item.indexedAt
                                    ) || 0
                                )
                                : 0,

                        countryConfidence:
                            item.countryScore,

                        vlogScore:
                            item.vlogScore,

                        engagementScore:
                            item.engagementScore
                    })
                )
    }
);
                


                    return;
                }


                // =================================================
                // MASTODON VLOGS
                // =================================================

                if (
                    req.method ===
                        "GET" &&
                    pathname ===
                        "/api/mastodon/vlogs"
                ) {

                    const rawCountry =
                        cleanText(
                            requestUrl
                                .searchParams
                                .get(
                                    "country"
                                )
                        );


                    /*
                     * IMPORTANT:
                     *
                     * Do NOT do:
                     *
                     * (rawCountry || "GLOBAL")
                     *     .slice(0,2)
                     *
                     * because GLOBAL becomes "GL".
                     */

                    const normalizedCountry =
    cleanText(rawCountry)
        .toUpperCase();

const country =
    normalizedCountry === "GLOBAL"
        ? "GLOBAL"
        : (
            /^[A-Z]{2}$/.test(normalizedCountry)
                ? normalizedCountry
                : "GLOBAL"
        );


                    const requestedLimit =
                        Math.min(
                            Math.max(
                                Number(
                                    requestUrl
                                        .searchParams
                                        .get(
                                            "limit"
                                        )
                                ) || 10,
                                1
                            ),
                            30
                        );

                    const cursor =
    cleanText(
        requestUrl
            .searchParams
            .get("cursor")
    ) || null;

                    console.log(
                        `🐘 API MASTODON` +
                        ` | country=${country}` +
                        ` | limit=${requestedLimit}`
                    );


                   const result =
    await fetchMastodonVlogs(
        country,
        requestedLimit,
        cursor
    );

                    /*
                     * FIX:
                     *
                     * fetchMastodonVlogs returns:
                     *
                     * {
                     *   videos,
                     *   debug,
                     *   tiers
                     * }
                     *
                     * So response must use
                     * result.debug and result.tiers.
                     */

                    sendJson(
    res,
    200,
    {
        status:
            "success",

        provider:
            "mastodon",

        country,

        requested:
            requestedLimit,

        returned:
            result.videos.length,

        timeMs:
            Date.now() -
            startedAt,

        debug:
            result.debug,

        tiers:
            result.tiers,

        nextCursor:
            result.nextCursor,

        hasMore:
            result.hasMore,

        videos:
            result.videos.map(
                item => ({
                    uniqueId:
                        item.uniqueId,

                    provider:
                        "mastodon",

                    videoUrl:
                        item.videoUrl,

                    thumbnailUrl:
                        item.thumbnailUrl,

                    originalPostUrl:
                        item.originalPostUrl,

                    title:
                        item.title,

                    description:
                        item.description,

                    creatorId:
                        item.creatorId,

                    creatorName:
                        item.creatorName,

                    creatorHandle:
                        item.creatorHandle,
                    
                    creatorAvatar:
                        item.creatorAvatar,

                    language:
                        item.language,

                    detectedCountry:
                        item.detectedCountry,

                    views:
                        item.views,

                    likes:
                        item.likes,

                    comments:
                        item.comments,

                    shares:
                        item.shares,

                    publishedAt:
                        item.publishedAt,

                    countryConfidence:
                        item.countryConfidence,

                    vlogScore:
                        item.vlogScore,

                    engagementScore:
                        item.engagementScore
                })
            )
    }
);


                    return;
                }


                // =================================================
                // NOT FOUND
                // =================================================

                sendJson(
                    res,
                    404,
                    {

                        status:
                            "error",

                        error:
                            "Not found",

                        path:
                            pathname
                    }
                );


            } catch (error) {

                console.error(
                    "❌ SERVER ERROR",
                    error
                );


                sendJson(
                    res,
                    500,
                    {

                        status:
                            "error",

                        error:
                            error?.message ||
                            "Internal server error"
                    }
                );
            }
        }
    );

// ============================================================
// STARTUP WARMING
// ============================================================

async function warmSocialFeedsOnStartup() {

    /*
     * Start with GLOBAL first because it can act as
     * fallback for every country.
     *
     * IN is warmed too because it is currently an
     * important active market.
     *
     * Later we can expand this list without touching
     * Android.
     */
    const countries = (process.env.STARTUP_WARM_COUNTRIES || "GLOBAL")
        .split(",")
        .map(c => cleanText(c).toUpperCase())
        .filter(c => c === "GLOBAL" || /^[A-Z]{2}$/.test(c));


    console.log(
        `🔥 STARTUP WARMING SCHEDULED` +
        ` | countries=${countries.join(",")}`
    );


    for (
        const country
        of countries
    ) {

        try {

            const existing =
                getWarmSocialCacheEntry(
                    country
                );


            if (
                isWarmSocialCacheFresh(
                    existing
                )
            ) {

                console.log(
                    `⚡ STARTUP WARM SKIP` +
                    ` | country=${country}` +
                    ` | reason=already_fresh`
                );

                continue;
            }


            console.log(
                `🔥 STARTUP WARM BEGIN` +
                ` | country=${country}`
            );


            const videos =
                await buildWarmSocialFeed(
                    country
                );


            console.log(
                `✅ STARTUP WARM READY` +
                ` | country=${country}` +
                ` | videos=${videos.length}`
            );


        } catch (error) {

            /*
             * IMPORTANT:
             * Cache warming must NEVER crash the server.
             */
            console.log(
                `⚠️ STARTUP WARM FAILED` +
                ` | country=${country}` +
                ` | error=${error?.message || error}`
            );
        }
    }


    console.log(
        "🔥 STARTUP WARMING FINISHED"
    );
}

// ============================================================
// YOUTUBE-STYLE PRE-INDEXED CATALOG (FIRESTORE)
// ============================================================

const INDEXED_VIDEOS_COLLECTION = "indexed_videos";
const INDEXED_VIDEO_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

const INDEXER_INTERVAL_MS = 10 * 60 * 1000;
const PRIORITY_INDEX_COOLDOWN_MS = 5 * 60 * 1000;

const indexingInFlight = new Set();
const lastPriorityIndexAt = new Map();

function interleaveByProviderServer(videos = []) {
    const queues = {
        bluesky: [],
        mastodon: [],
        other: []
    };

    for (const item of videos) {
        const provider = cleanText(item?.provider).toLowerCase();
        if (queues[provider]) {
            queues[provider].push(item);
        } else {
            queues.other.push(item);
        }
    }

    const buckets = [queues.bluesky, queues.mastodon, queues.other].filter(
        list => list.length > 0
    );

    const mixed = [];
    while (true) {
        let added = false;
        for (const bucket of buckets) {
            if (bucket.length > 0) {
                mixed.push(bucket.shift());
                added = true;
            }
        }
        if (!added) break;
    }

    return mixed;
}

function presentCatalogVideos(items = [], limit = 15) {
    const cleaned = items.map(item => {
        const rawTitle = cleanText(item?.title || item?.caption)
            .replace(/\s+/g, " ")
            .trim();
        const rawDesc = cleanText(item?.description || item?.caption || rawTitle)
            .replace(/\s+/g, " ")
            .trim();
        const fallbackTitle =
            rawDesc.slice(0, 90) ||
            `${cleanText(item?.creatorName) || "Creator"} vlog`;

        return {
            ...item,
            title: (rawTitle || fallbackTitle).slice(0, 120),
            description: rawDesc.slice(0, 500)
        };
    });

    const mixed = interleaveByProviderServer(cleaned);
    const result = [];
    const deferred = [];
    let lastCreatorKey = "";

    for (const item of mixed) {
        const creatorKey =
            `${cleanText(item?.provider)}:${cleanText(item?.creatorId || item?.creatorName)}`
                .toLowerCase();

        if (creatorKey && creatorKey === lastCreatorKey) {
            deferred.push(item);
            continue;
        }

        result.push(item);
        lastCreatorKey = creatorKey;
        if (result.length >= limit) break;
    }

    for (const item of deferred) {
        if (result.length >= limit) break;
        result.push(item);
    }

    return result;
}

async function upsertIndexedVideos(countryCode, videos) {
    if (!USE_FIRESTORE_CATALOG || !firebaseAdminReady || !Array.isArray(videos) || videos.length === 0)
 {
        return 0;
    }

    const country = cleanText(countryCode || "GLOBAL").toUpperCase();
    const db = admin.firestore();
    const batch = db.batch();
    let written = 0;

    for (const item of videos) {
        if (!isSafeSocialVideo(item)) continue;

        const uniqueId = cleanText(item?.uniqueId || item?.id);
        const videoUrl = cleanText(item?.videoUrl);
        if (!uniqueId || !videoUrl) continue;

        const countryConfidence = safeNumber(
            item?.countryConfidence ?? item?.countryScore
        );
        const creatorConfidence = safeNumber(item?.creatorCountryConfidence);

        if (
            country !== "GLOBAL" &&
            countryConfidence < 55 &&
            creatorConfidence < 70
        ) {
            continue;
        }

        const docId = Buffer.from(`${country}:${uniqueId}`)
            .toString("base64url")
            .slice(0, 120);

        const ref = db.collection(INDEXED_VIDEOS_COLLECTION).doc(docId);
        const publishedAt = safeNumber(item?.publishedAt) || Date.now();

        batch.set(
            ref,
            {
                uniqueId,
                provider: cleanText(item?.provider).toLowerCase(),
                country,
                videoUrl,
                thumbnailUrl: item?.thumbnailUrl || null,
                originalPostUrl: item?.originalPostUrl || null,
                title: cleanText(item?.title || item?.caption).slice(0, 180),
                description: cleanText(item?.description || item?.caption).slice(0, 600),
                creatorId: cleanText(item?.creatorId),
                creatorName: cleanText(item?.creatorName),
                creatorHandle: cleanText(item?.creatorHandle),
                creatorAvatar: item?.creatorAvatar || null,
                language: item?.language || null,
                detectedCountry: country === "GLOBAL" ? null : country,
                views: safeNumber(item?.views),
                likes: safeNumber(item?.likes),
                comments: safeNumber(item?.comments),
                shares: safeNumber(item?.shares),
                countryConfidence,
                creatorCountryConfidence: creatorConfidence,
                vlogScore: safeNumber(item?.vlogScore),
                engagementScore: safeNumber(item?.engagementScore),
                publishedAt,
                indexedAtMs: Date.now()
            },
            { merge: true }
        );

        written++;
        if (written >= 400) break;
    }

    if (written > 0) {
        await batch.commit();
    }

    return written;
}

async function pruneOldIndexedVideos() {
    if (pgPool) {
        try {
            const cutoff = Date.now() - INDEXED_VIDEO_MAX_AGE_MS;
            const res = await pgPool.query(
                "DELETE FROM indexed_videos WHERE published_at < $1",
                [cutoff]
            );
            if (res.rowCount > 0) {
                console.log(`🧹 POSTGRES PRUNED | deleted=${res.rowCount}`);
            }
        } catch (error) {
            console.log("⚠️ POSTGRES PRUNE ERROR |", error?.message || error);
        }
    }

    if (!USE_FIRESTORE_CATALOG || !firebaseAdminReady) return;
    try {
        const cutoff = Date.now() - INDEXED_VIDEO_MAX_AGE_MS;
        const db = admin.firestore();
        const oldSnap = await db
            .collection(INDEXED_VIDEOS_COLLECTION)
            .where("publishedAt", "<", cutoff)
            .limit(150)
            .get();

        if (oldSnap.empty) return;

        const batch = db.batch();
        for (const doc of oldSnap.docs) {
            batch.delete(doc.ref);
        }
        await batch.commit();
        console.log(`🧹 INDEXER PRUNED | deleted=${oldSnap.size}`);
    } catch (error) {
        console.log("⚠️ INDEXER PRUNE ERROR |", error?.message || error);
    }
}


const indexedCatalogMemory = new Map();

function isStrictCountryMatch(countryCode, item) {
    const code = cleanText(countryCode || "").toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) return false;

    const creatorCtry = cleanText(item?.creatorCountry).toUpperCase();
    const creatorConf = safeNumber(item?.creatorCountryConfidence);
    const postConf = safeNumber(item?.countryConfidence ?? item?.countryScore);
    const detected = cleanText(item?.detectedCountry).toUpperCase();

    if (detected && detected !== code) return false;
    if (creatorCtry && creatorCtry !== "UNKNOWN" && creatorCtry !== code) {
        return false;
    }

    return (
        detected === code ||
        (creatorCtry === code && creatorConf >= 70) ||
        postConf >= 55
    );
}

function saveCatalogMemory(countryCode, videos = []) {
    const code = cleanText(countryCode || "").toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) return;

    const existing = indexedCatalogMemory.get(code) || [];
    const byId = new Map();

    for (const item of [...videos, ...existing]) {
        if (!isSafeSocialVideo(item)) continue;
        if (!isStrictCountryMatch(code, item)) continue;

        const id =
            cleanText(item?.uniqueId || item?.id) ||
            cleanText(item?.videoUrl);
        if (id && !byId.has(id)) {
            byId.set(id, item);
        }
    }

    const sorted = Array.from(byId.values())
        .sort((a, b) => safeNumber(b?.publishedAt) - safeNumber(a?.publishedAt))
        .slice(0, 500);

    indexedCatalogMemory.set(code, sorted);
}


async function runBackgroundCatalogIndex(countryCode) {
    const code = cleanText(countryCode).toUpperCase();
    if (!code || indexingInFlight.has(code)) return;

    indexingInFlight.add(code);
    try {
        const built = await buildWarmSocialFeed(code);
        saveCatalogMemory(code, built);
        void saveCatalogPostgres(code, built).catch(err => {
            console.log("⚠️ POSTGRES SAVE FAILED |", err?.message || err);
        });
        const saved = await upsertIndexedVideos(code, built);
        console.log(
            `📦 INDEXER DONE | country=${code} | built=${built.length} | saved=${saved}`
        );
    } catch (error) {
        console.log(
            `⚠️ INDEXER ERROR | country=${code} |`,
            error?.message || error
        );
    } finally {
        indexingInFlight.delete(code);
    }
}


function triggerPriorityCatalogIndex(countryCode) {
    const code = cleanText(countryCode).toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) return;

    const cachedCount = (indexedCatalogMemory.get(code) || []).length;
    const cooldownMs = cachedCount < 30
        ? 30 * 1000
        : PRIORITY_INDEX_COOLDOWN_MS;

    const now = Date.now();
    const lastRun = lastPriorityIndexAt.get(code) || 0;
    if (now - lastRun < cooldownMs) return;

    lastPriorityIndexAt.set(code, now);
    void runBackgroundCatalogIndex(code);
}


const activeCountries = new Map();
const ACTIVE_COUNTRY_TTL_MS = 24 * 60 * 60 * 1000;
let indexerCursor = 0;

function markCountryActive(countryCode) {
    const code = cleanText(countryCode).toUpperCase();
    if (/^[A-Z]{2}$/.test(code)) {
        activeCountries.set(code, Date.now());
    }
}


async function runNextGlobalIndexCycle() {
    const now = Date.now();
    for (const [code, lastSeen] of activeCountries.entries()) {
        if (now - lastSeen > ACTIVE_COUNTRY_TTL_MS) {
            activeCountries.delete(code);
        }
    }

    const queue = Array.from(activeCountries.keys());
    if (queue.length === 0) return;

    const targetCountry = queue[indexerCursor % queue.length];
    indexerCursor++;

    await runBackgroundCatalogIndex(targetCountry);
    await pruneOldIndexedVideos();
}

setInterval(() => {
    void runNextGlobalIndexCycle();
}, INDEXER_INTERVAL_MS);
server.listen(
    PORT,
    () => {

        console.log(
            `🚀 Vlogger Social Video API running on port ${PORT}`
        );

        console.log(
    "🦋 Bluesky mode=PUBLIC"
);

        console.log(
            `🐘 Mastodon configured=${Boolean(
                MASTODON_ACCESS_TOKEN
            )}`
        );
    }
);

void initPostgresCatalog().finally(() => {
        const bootCountries = (process.env.STARTUP_WARM_COUNTRIES || "")
        .split(",")
        .map(c => cleanText(c).toUpperCase())
        .filter(c => /^[A-Z]{2}$/.test(c));


    for (const code of bootCountries) {
        markCountryActive(code);
        void runBackgroundCatalogIndex(code);
    }
});

// ============================================================
// START SERVER
// ============================================================



