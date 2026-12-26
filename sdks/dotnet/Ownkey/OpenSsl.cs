using System.Runtime.InteropServices;

namespace Ownkey;

// .NET 10 has no standalone Ed25519 API. Use Linux's OpenSSL 3 one-shot verifier.
internal static class OpenSsl
{
    private const string Crypto = "libcrypto.so.3";

    [DllImport(Crypto)]
    private static extern nint EVP_PKEY_new_raw_public_key_ex(nint ctx, string type, nint props, byte[] key, nuint size);
    [DllImport(Crypto)]
    private static extern nint EVP_MD_CTX_new();
    [DllImport(Crypto)]
    private static extern int EVP_DigestVerifyInit(nint ctx, nint pctx, nint type, nint engine, nint key);
    [DllImport(Crypto)]
    private static extern int EVP_DigestVerify(nint ctx, byte[] sig, nuint sigSize, byte[] data, nuint size);
    [DllImport(Crypto)]
    private static extern void EVP_MD_CTX_free(nint ctx);
    [DllImport(Crypto)]
    private static extern void EVP_PKEY_free(nint key);

    internal static bool Verify(byte[] publicKey, byte[] message, byte[] signature)
    {
        if (!OperatingSystem.IsLinux()) return false;
        nint key = 0, ctx = 0;
        try
        {
            key = EVP_PKEY_new_raw_public_key_ex(0, "ED25519", 0, publicKey, (nuint)publicKey.Length);
            ctx = EVP_MD_CTX_new();
            return key != 0 && ctx != 0 && EVP_DigestVerifyInit(ctx, 0, 0, 0, key) == 1 &&
                EVP_DigestVerify(ctx, signature, (nuint)signature.Length, message, (nuint)message.Length) == 1;
        }
        catch (DllNotFoundException) { return false; }
        finally
        {
            if (ctx != 0) EVP_MD_CTX_free(ctx);
            if (key != 0) EVP_PKEY_free(key);
        }
    }
}
