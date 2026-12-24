package cn.household.hub;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** One dashboard origin and, on the LAN only, its Home Assistant sign-in origin. */
final class Endpoint {
    // Check the raw authority before case folding. Reject userinfo, encoded hosts,
    // non-ASCII lookalikes and browser-specific interpretations of ports.
    private static final Pattern AUTHORITY = Pattern.compile(
            "([A-Za-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?");
    private static final Pattern DOMAIN = Pattern.compile(
            "(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}");
    private static final Pattern IPV4 = Pattern.compile(
            "(?:0|[1-9][0-9]{0,2})(?:\\.(?:0|[1-9][0-9]{0,2})){3}");
    // web/auth/passkeys.mjs issues 32 random bytes encoded as unpadded base64url.
    private static final Pattern PAIR = Pattern.compile("pair=[A-Za-z0-9_-]{43}");

    final String origin;
    final boolean remote;
    final boolean secure;
    // Only this first navigation may carry a pairing token. Persist 'origin' alone.
    final String initialUrl;

    private final String authority;
    private final String loginAuthority;

    private Endpoint(String host, int port, boolean remote, boolean secure, String pair) {
        this.remote = remote;
        this.secure = secure;
        authority = port == 443 ? host : host + ":" + port;
        loginAuthority = remote ? null : host + (secure ? ":8124" : ":8123");
        origin = (secure ? "https://" : "http://") + authority;
        initialUrl = origin + "/" + (pair == null ? "" : "#" + pair);
    }

    static Endpoint parse(String input, boolean remote) {
        String text = input == null ? "" : input.trim();
        if (text.isEmpty()) throw new IllegalArgumentException("请输入家庭管家的地址。");
        boolean explicit = text.contains("://");
        URI uri = readUrl(explicit ? text : "https://" + text);
        if (uri == null || uri.getRawQuery() != null || !rootPath(uri)) {
            throw new IllegalArgumentException("请填写看板首页地址，不要包含其他路径、账号或查询参数。");
        }
        Matcher parts = AUTHORITY.matcher(uri.getRawAuthority());
        if (!parts.matches()) {
            throw new IllegalArgumentException("请检查主机和端口，不要填写账号或密码。");
        }
        String host = parts.group(1).toLowerCase(Locale.ROOT);
        int port = parts.group(2) == null ? -1 : Integer.parseInt(parts.group(2));
        String pair = uri.getRawFragment();
        if (pair != null && !(remote && explicit && "/".equals(uri.getRawPath()) && PAIR.matcher(pair).matches())) {
            throw new IllegalArgumentException("请填写看板首页地址，或粘贴管家生成的完整公网配对链接。");
        }
        boolean https = "https".equalsIgnoreCase(uri.getScheme());
        if (remote) {
            if (!https || !DOMAIN.matcher(host).matches()) {
                throw new IllegalArgumentException("公网入口需要 HTTPS 域名，例如 https://home.example.com。");
            }
            if (port == -1) port = 443;
            if (!remotePort(port)) {
                throw new IllegalArgumentException("公网端口请使用 443 或未被管家保留的高位端口，例如 8443。");
            }
            return new Endpoint(host, port, true, true, pair);
        }

        if (!privateAddress(host)) {
            throw new IllegalArgumentException("请填写管家主机的局域网 IPv4 地址，例如 192.168.1.100。");
        }
        if (!explicit && port == 8765) https = false;
        if (port == -1) port = https ? 8766 : 8765;
        if (https && port != 8766) {
            throw new IllegalArgumentException("局域网 HTTPS 看板使用 8766 端口。其他 HTTP 端口请明确填写 http://。");
        }
        if (!https && (port < 1024 || port > 65535 || port == 8123 || port == 8124 || port == 8766)) {
            throw new IllegalArgumentException("请填写局域网 HTTP 看板端口，默认是 8765。");
        }
        return new Endpoint(host, port, false, https, null);
    }

    boolean isDashboard(String url) {
        return allowedUrl(url, false) != null;
    }

    boolean allows(String url) {
        return allowedUrl(url, true) != null;
    }

    boolean isHome(String url) {
        URI uri = allowedUrl(url, false);
        if (uri == null || uri.getRawQuery() != null || !rootPath(uri)) return false;
        String page = uri.getRawFragment();
        return page == null || "devices".equals(page) || "agent".equals(page)
                || "memory".equals(page) || "capabilities".equals(page) || "tasks".equals(page)
                || "transfers".equals(page);
    }

    private URI allowedUrl(String url, boolean withLogin) {
        URI uri = readUrl(url);
        if (uri == null || secure != "https".equalsIgnoreCase(uri.getScheme())) return null;
        String raw = uri.getRawAuthority();
        if (!AUTHORITY.matcher(raw).matches()) return null;
        if (authority.equalsIgnoreCase(raw) || (authority + ":443").equalsIgnoreCase(raw)) return uri;
        return withLogin && raw.equals(loginAuthority) ? uri : null;
    }

    private static URI readUrl(String url) {
        if (url == null) return null;
        try {
            URI uri = new URI(url);
            return uri.getRawAuthority() != null && ("https".equalsIgnoreCase(uri.getScheme())
                    || "http".equalsIgnoreCase(uri.getScheme())) ? uri : null;
        } catch (URISyntaxException invalid) {
            // The parser exception contains the entire input, including possible secrets.
            return null;
        }
    }

    private static boolean rootPath(URI uri) {
        return "".equals(uri.getRawPath()) || "/".equals(uri.getRawPath());
    }

    private static boolean privateAddress(String host) {
        if (!IPV4.matcher(host).matches()) return false;
        String[] parts = host.split("\\.");
        for (String part : parts) if (Integer.parseInt(part) > 255) return false;
        int first = Integer.parseInt(parts[0]);
        int second = Integer.parseInt(parts[1]);
        return first == 10 || (first == 172 && second >= 16 && second <= 31)
                || (first == 192 && second == 168);
    }

    // Keep this list and DOMAIN in sync with web/network/remote-origin.mjs.
    private static boolean remotePort(int port) {
        return port == 443 || (port >= 1024 && port <= 65535 && port != 8123 && port != 8124
                && port != 8765 && port != 8766 && port != 18443 && port != 18765 && port != 19443);
    }
}
