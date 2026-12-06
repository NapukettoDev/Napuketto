// 3 × 2 grayscale PNG with a complete zlib stream and chunk CRCs.
export const pngFixture = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAAAAAC4HznGAAAAEElEQVR4nGNgUHBgSGhYAAAEyAHhrBOyxgAAAABJRU5ErkJggg==",
    "base64",
);

// Tencent SILK v3 encoding of two seconds of 8 kHz mono silence (100 × 20 ms packets).
export const silkFixture = Buffer.concat([
    Buffer.from("\x02#!SILK_V3", "ascii"),
    Buffer.from(
        `08002a2c4aaae7d159ef${"08002a2c4aaae892442f08002a2c4aaae812dedf".repeat(49)}08002a2c4aaae892442f`,
        "hex",
    ),
]);
