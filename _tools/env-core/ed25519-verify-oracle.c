/* Test-only stdin/stdout shim over unmodified Core-linked libsodium.
 * No private keys, signing, network, database or cryptographic implementation.
 * Records are public-key32 || detached-signature64 || message-hash32.
 */
#include <sodium.h>
#include <stdio.h>

int main(void) {
    unsigned char input[128];
    size_t count;
    unsigned int index = 0;
    if (sodium_init() < 0) return 2;
    printf("{\"sodiumVersion\":\"%s\"}\n", sodium_version_string());
    while ((count = fread(input, 1, sizeof input, stdin)) != 0) {
        if (count != sizeof input) return 3;
        int valid = crypto_sign_verify_detached(input + 32, input + 96, 32, input) == 0;
        printf("{\"index\":%u,\"accepted\":%s}\n", index++, valid ? "true" : "false");
    }
    return ferror(stdin) ? 4 : 0;
}
