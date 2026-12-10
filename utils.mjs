export function toBase64(value) {
    const text = String(value);
    let bytes;

    if (typeof TextEncoder === "function") {
        bytes = new TextEncoder().encode(text);
    } else {
        const utf8Text = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g,
            (_, hex) => String.fromCharCode(parseInt(hex, 16))
        );
        bytes = Uint8Array.from(utf8Text, character => character.charCodeAt(0));
    }

    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let base64 = "";

    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const c = i + 2 < bytes.length ? bytes[i + 2] : 0;

        base64 += alphabet[(a >> 2) & 63];
        base64 += alphabet[((a & 3) << 4) | ((b >> 4) & 15)];
        base64 += i + 1 < bytes.length ? alphabet[((b & 15) << 2) | ((c >> 6) & 3)] : "=";
        base64 += i + 2 < bytes.length ? alphabet[c & 63] : "=";
    }

    return base64;
}
