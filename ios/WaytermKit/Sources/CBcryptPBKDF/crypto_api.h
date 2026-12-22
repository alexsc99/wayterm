/* Wayterm: SHA-512 from CommonCrypto instead of OpenSSH's bundled SUPERCOP code. */
#ifndef WAYTERM_CRYPTO_API_H
#define WAYTERM_CRYPTO_API_H

#include <CommonCrypto/CommonDigest.h>

#define crypto_hash_sha512_BYTES 64

static inline int crypto_hash_sha512(unsigned char *out, const void *in, unsigned long long length) {
    CC_SHA512(in, (CC_LONG)length, out);
    return 0;
}

#endif
