package cn.household.hub;

import java.util.Base64;

/** Run on the host JDK without an emulator, server or network connection. */
public final class EndpointTest {
    private static int checks;

    public static void main(String[] args) {
        lan();
        remote();
        pairing();
        navigation();
        System.out.println("Endpoint: " + checks + " checks passed");
    }

    private static void lan() {
        address(" 192.168.1.100 ", false, "https://192.168.1.100:8766");
        address("10.0.0.1:8766/", false, "https://10.0.0.1:8766");
        address("HTTPS://172.16.1.2/", false, "https://172.16.1.2:8766");
        address("172.31.255.254:8765", false, "http://172.31.255.254:8765");
        address("HTTP://10.20.30.40", false, "http://10.20.30.40:8765");
        for (int port : new int[] {1024, 8765, 9000, 65535}) {
            String url = "http://192.168.1.1:" + port;
            address(url + "/", false, url);
        }
        reject(false, null, "", "  ", "http://", "127.0.0.1", "192.169.0.1", "169.254.1.1",
                "172.15.1.1", "172.32.1.1", "8.8.8.8", "100.64.0.1", "localhost", "home.example.com",
                "[::1]", "[::ffff:192.168.1.1]", "10.1", "10.0.1", "10.0.0.256", "10.0.000.1",
                "010.0.0.1", "0x0a.0.0.1", "167772161", "10.0.0.1.", "10.0.0.1:9000",
                "https://10.0.0.1:8765", "http://10.0.0.1:8766", "https://10.0.0.1:443",
                "https://10.0.0.1:8124", "http://10.0.0.1:8123", "http://10.0.0.1:8124",
                "http://10.0.0.1:1023", "http://10.0.0.1:65536", "http://10.0.0.1:08765",
                "http://10.0.0.1:8765?user=SECRET", "10.0.0.1/#devices", "https://10.0.0.1/auth/login");
    }

    private static void remote() {
        address(" Home.Example.COM/ ", true, "https://home.example.com");
        address("HTTPS://home.example.com:443/", true, "https://home.example.com");
        address("a.b-c.example:8443", true, "https://a.b-c.example:8443");
        for (int port : new int[] {1024, 8443, 10443, 65535}) {
            String url = "https://home.example.com:" + port;
            address(url, true, url);
        }
        for (int port : new int[] {0, 80, 1023, 8123, 8124, 8765, 8766, 18443, 18765, 19443, 65536}) {
            reject(true, "https://home.example.com:" + port);
        }
        String label = new String(new char[63]).replace('\0', 'a');
        reject(true, null, " ", "localhost", "10.0.0.1", "127.0.0.1:443", "[::1]", ".example.com",
                "bad..com", "host.a", "host.t2", "host.123", "-host.test", "host-.test", "host..test",
                "host_.test", "host.test.", "地址.test", label + "b.test", label + "." + label + "." + label + "." + label,
                "http://home.example.com", "ws://home.example.com", "https:home.example.com",
                "https://example.com:", "https://example.com:08443", "https://example.com:0443",
                "https://SECRET@example.com", "https://@example.com", "https://%65xample.com",
                "https://example.com/?", "example.com/?access_token=SECRET", "example.com#",
                "example.com/#agent", "example.com//", "example.com/.", "example.com/foo/..",
                "example.com/%2E", "//example.com", "https:///example.com", "https://example.com\\@evil.test");
    }

    private static void pairing() {
        byte[] bytes = new byte[32];
        bytes[0] = (byte) 0xfb;
        bytes[1] = (byte) 0xff;
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        String pair = "#pair=" + token;
        Endpoint entry = Endpoint.parse("https://Home.Example.com:443/" + pair, true);
        check(entry.origin.equals("https://home.example.com"), "pair secret leaked into origin");
        check(entry.initialUrl.equals(entry.origin + "/" + pair), "pair link not preserved");
        check(entry.allows(entry.initialUrl) && !entry.isHome(entry.initialUrl), "pair navigation");
        check(Endpoint.parse(entry.origin, true).initialUrl.equals(entry.origin + "/"), "pair replay");
        reject(true, "home.example.com/" + pair, "https://home.example.com" + pair,
                "https://home.example.com/#pair=SECRET", entry.initialUrl + "=", entry.initialUrl + "&more",
                "https://home.example.com/?x=1" + pair, "https://home.example.com/#pair=%2F" + token);
        reject(false, "https://10.0.0.1:8766/" + pair);
    }

    private static void navigation() {
        Endpoint tls = Endpoint.parse("10.0.0.1", false);
        Endpoint plain = Endpoint.parse("http://10.0.0.1:9000", false);
        Endpoint publicSite = Endpoint.parse("home.example.com", true);
        Endpoint alternate = Endpoint.parse("home.example.com:8443", true);
        for (Endpoint endpoint : new Endpoint[] {tls, plain, publicSite, alternate}) {
            String origin = endpoint.origin;
            for (String path : new String[] {"", "/", "/#devices", "/#agent", "/#memory", "/#capabilities", "/#transfers"}) {
                check(endpoint.isHome(origin + path) && endpoint.isDashboard(origin + path)
                        && endpoint.allows(origin + path), "home " + path);
            }
            for (String path : new String[] {"/auth/login", "/auth/callback?code=SECRET&state=x",
                    "/?auth=trusted", "/?", "/#pair=SECRET", "/#%61gent", "/#devices&x=1", "/#unknown", "/api/session"}) {
                check(endpoint.allows(origin + path) && endpoint.isDashboard(origin + path)
                        && !endpoint.isHome(origin + path), "non-home path");
            }
            blocked(endpoint, null, "", "/#agent", "file:///etc/hosts", "javascript:alert(1)",
                    "data:text/html,hello", "intent://test", "blob:" + origin + "/", origin + "@evil.test/",
                    origin + ".evil.test/", origin + "\\@evil.test/", origin + "%2fevil.test/",
                    origin + ":443:443/", origin + "\n.evil.test/", origin + " /");
        }
        String signIn = "/auth/authorize?client_id=https%3A%2F%2F10.0.0.1%3A8766%2F&state=value";
        String login = "https://10.0.0.1:8124" + signIn;
        check(tls.allows(login) && !tls.isDashboard(login) && !tls.isHome(login), "HA TLS login");
        check(plain.allows("http://10.0.0.1:8123/auth/authorize"), "HA HTTP login");
        blocked(tls, "http://10.0.0.1:8766/", "https://10.0.0.1/", "https://10.0.0.2:8124/",
                "https://10.0.0.1:8123/", "https://10.0.0.1:08766/", "http://10.0.0.1:8123/");
        blocked(plain, login, "http://10.0.0.1:8124/", "http://10.0.0.1:8765/", "http://10.0.0.1/");
        check(publicSite.isDashboard("HTTPS://HOME.EXAMPLE.COM:443/path"), "canonical HTTPS origin");
        blocked(publicSite, login, alternate.origin, "https://home.example.com:8124/",
                "http://home.example.com/", "https://home.example.com./", "https://SECRET@home.example.com/",
                "https://%68ome.example.com/", "https://home.example.com:0443/", "https://home.example.com:/");
        blocked(alternate, publicSite.origin, "https://home.example.com:443/", login);
    }

    private static void address(String input, boolean remote, String expected) {
        Endpoint endpoint = Endpoint.parse(input, remote);
        check(endpoint.remote == remote && endpoint.secure == expected.startsWith("https://")
                && expected.equals(endpoint.origin) && (expected + "/").equals(endpoint.initialUrl), "origin " + expected);
    }

    private static void reject(boolean remote, String... values) {
        for (String value : values) {
            try {
                Endpoint.parse(value, remote);
                throw new AssertionError("unexpected address accepted at check " + checks);
            } catch (IllegalArgumentException error) {
                check(error.getCause() == null && !error.getMessage().contains("SECRET"), "sensitive error");
            }
        }
    }

    private static void blocked(Endpoint endpoint, String... values) {
        for (String value : values) {
            check(!endpoint.allows(value) && !endpoint.isDashboard(value) && !endpoint.isHome(value), "blocked origin");
        }
    }

    private static void check(boolean result, String name) {
        if (!result) throw new AssertionError(name + " at check " + checks);
        checks++;
    }
}
