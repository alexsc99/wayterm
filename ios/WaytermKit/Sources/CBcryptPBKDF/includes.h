/* Wayterm: replaces OpenSSH's configure-generated header for the three unmodified files taken
 * from openssh-portable V_9_9_P2 (openbsd-compat/blowfish.c, blf.h, bcrypt_pbkdf.c). */
#ifndef WAYTERM_INCLUDES_H
#define WAYTERM_INCLUDES_H

#define __STDC_WANT_LIB_EXT1__ 1
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define HAVE_STDLIB_H 1

static inline void explicit_bzero(void *buffer, size_t length) {
    memset_s(buffer, length, 0, length);
}

static inline void freezero(void *buffer, size_t length) {
    if (buffer == NULL) return;
    explicit_bzero(buffer, length);
    free(buffer);
}

#include "blf.h"
#include "bcrypt_pbkdf.h"

#endif
