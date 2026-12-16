# curl-impersonate 二进制放置目录

把 [curl-impersonate](https://github.com/lwthiker/curl-impersonate) 的发布包解压到这里，例如：

```text
deploy/curl-impersonate/
├─ curl_chrome131
├─ curl_chrome124
├─ curl_safari18_0
├─ curl_firefox133
└─ lib/
```

然后设置环境变量指向具体二进制：

```bash
# Linux/macOS
export CK_CURL_BIN=$(pwd)/deploy/curl-impersonate/curl_chrome131

# Windows
$env:CK_CURL_BIN = "$PWD\deploy\curl-impersonate\curl_chrome131.exe"
```

侧车启动时会自动检测：

- 检测到 → `GET /health` 返回 `"engine": "curl-impersonate"`，此时 **JA3/JA4 是真实浏览器的**
- 未检测到 → 返回 `"engine": "node-tls"`，JA3/JA4 为 Node/OpenSSL 的真实指纹（降级但**不伪造**）

## 下载

```bash
# Linux x86_64
curl -L -o ci.tar.gz https://github.com/lwthiker/curl-impersonate/releases/download/v0.6.1/curl-impersonate-v0.6.1.x86_64-linux-gnu.tar.gz
tar xzf ci.tar.gz -C deploy/curl-impersonate
```

> 侧车协议不变，换成自研 TLS 库（uTLS / rquest / boring）也只需替换 `handleFetch` 里的实现。
