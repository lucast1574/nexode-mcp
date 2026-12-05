# Verify hybrid post-quantum TLS

Nexode's public HTTPS endpoints can negotiate TLS 1.3 with `X25519MLKEM768` when both peers support it. The Nexode MCP uses its Node runtime for HTTPS to the API. Node 22.23.5 and Node 24.18.0 were verified with the production API.

Use a client that supports the group, such as OpenSSL 3.5+, and substitute the exact hostname serving the application.

```sh
openssl s_client -brief -connect app.nexode.app:443 -servername app.nexode.app \
  -verify_hostname app.nexode.app -verify_return_error -tls1_3 -groups X25519MLKEM768
```

Check that the handshake succeeds and the certificate verifies. Test normal HTTPS and application readiness separately. Run the check for each public hostname, including any customer domain. Report an unavailable client or unsupported group separately from ordinary HTTPS readiness.

The group protects the TLS key agreement for the connection being tested. Certificate signatures, proxy-to-origin TLS, database connections, and storage or backups each have their own configuration and verification. Keep hybrid TLS at the ingress or proxy and use standard primitives for application encryption at rest.
