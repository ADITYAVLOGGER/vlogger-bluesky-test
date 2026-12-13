const fs = require("fs");
const path = require("path");

const INPUT_FILE = path.join(
    __dirname,
    "cities15000.txt"
);

const OUTPUT_FILE = path.join(
    __dirname,
    "global-location-database.json"
);

if (!fs.existsSync(INPUT_FILE)) {
    console.error("❌ cities15000.txt not found!");
    process.exit(1);
}

function normalizeLocation(value) {
    return String(value || "")
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

const rows = fs.readFileSync(
    INPUT_FILE,
    "utf8"
).split(/\r?\n/);

const countryLocations = new Map();
const aliasCountries = new Map();

let processedRows = 0;

function addAlias(country, value) {
    const alias = normalizeLocation(value);

    if (
        !alias ||
        alias.length < 3 ||
        alias.length > 40
    ) {
        return;
    }

    if (!countryLocations.has(country)) {
        countryLocations.set(country, new Set());
    }

    countryLocations.get(country).add(alias);

    if (!aliasCountries.has(alias)) {
        aliasCountries.set(alias, new Set());
    }

    aliasCountries.get(alias).add(country);
}

for (const line of rows) {
    if (!line.trim()) continue;

    const columns = line.split("\t");

    // GeoNames columns:
    // 1 = Name
    // 2 = ASCII Name
    // 3 = Alternate Names
    // 9 = Country Code

    if (columns.length < 9) continue;

    const name = columns[1];
    const asciiName = columns[2];
    const alternateNames = columns[3] || "";
    const country = (columns[8] || "").toUpperCase();

    if (!/^[A-Z]{2}$/.test(country)) continue;

    addAlias(country, name);
    addAlias(country, asciiName);

    const aliases = alternateNames.split(",");

    // Limit alternate names per city to control database size.
    for (const alias of aliases.slice(0, 20)) {
        addAlias(country, alias);
    }

    processedRows++;
}

// Remove aliases appearing in multiple countries.
// This reduces false country assignments.
const database = {};

for (const [country, locations] of countryLocations) {
    const uniqueLocations = [];

    for (const location of locations) {
        const countries = aliasCountries.get(location);

        if (countries && countries.size === 1) {
            uniqueLocations.push(location);
        }
    }

    database[country] = {
        locations: uniqueLocations.sort()
    };
}

fs.writeFileSync(
    OUTPUT_FILE,
    JSON.stringify(database),
    "utf8"
);

const totalLocations = Object.values(database)
    .reduce(
        (total, item) => total + item.locations.length,
        0
    );

console.log("🌍 GLOBAL LOCATION DATABASE CREATED");
console.log("Countries:", Object.keys(database).length);
console.log("Processed cities:", processedRows);
console.log("Unique location names:", totalLocations);
console.log("Output:", OUTPUT_FILE);
