#ifndef WAYTERM_BCRYPT_PBKDF_H
#define WAYTERM_BCRYPT_PBKDF_H

#include <stddef.h>
#include <stdint.h>

/* Key derivation of passphrase protected OpenSSH private keys. Returns 0 on success. */
int bcrypt_pbkdf(const char *pass, size_t passlen, const uint8_t *salt, size_t saltlen,
                 uint8_t *key, size_t keylen, unsigned int rounds);

#endif
