package cn.household.hub;

import static org.junit.Assert.*;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.Random;
import javax.net.ssl.HttpsURLConnection;
import org.junit.Test;

public class TransferPickerTest {
    private static final class Response extends HttpsURLConnection {
        final byte[] bytes;
        long length;
        String type = "application/octet-stream";
        String disposition = "attachment; filename=\"download\"";

        Response(int status, int size) throws IOException {
            super(new URL("https://192.168.1.100:8766/api/transfers/test"));
            responseCode = status;
            length = size;
            bytes = new byte[size];
            new Random(1).nextBytes(bytes);
        }

        @Override public void connect() {}
        @Override public void disconnect() {}
        @Override public boolean usingProxy() { return false; }
        @Override public String getCipherSuite() { return ""; }
        @Override public Certificate[] getLocalCertificates() { return null; }
        @Override public Certificate[] getServerCertificates() { return null; }
        @Override public int getResponseCode() { return responseCode; }
        @Override public long getContentLengthLong() { return length; }
        @Override public String getContentType() { return type; }
        @Override public String getHeaderField(String field) {
            return "Content-Disposition".equals(field) ? disposition : null;
        }
        @Override public InputStream getInputStream() { return new ByteArrayInputStream(bytes); }
    }

    @Test public void downloadsEmptyAndMultiChunkFilesWithoutRedirectsOrCaching() throws IOException {
        for (int size : new int[]{0, 180001}) {
            Response response = new Response(200, size);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            TransferPicker.copy(response, "login=test", out, () -> true);
            assertArrayEquals(response.bytes, out.toByteArray());
            assertFalse(response.getInstanceFollowRedirects());
            assertFalse(response.getUseCaches());
            assertEquals("login=test", response.getRequestProperty("Cookie"));
            assertEquals("identity", response.getRequestProperty("Accept-Encoding"));
        }
    }

    @Test public void rejectsAccountChangesRedirectsErrorsAndDamagedDocuments() throws IOException {
        Response ok = new Response(200, 130000);
        ByteArrayOutputStream partial = new ByteArrayOutputStream();
        assertThrows(IOException.class, () -> TransferPicker.copy(ok, "login=test", partial, () -> partial.size() == 0));
        assertTrue(partial.size() > 0 && partial.size() < ok.length);
        Response json = new Response(200, 1);
        json.type = "application/json";
        Response inline = new Response(200, 1);
        inline.disposition = null;
        Response truncated = new Response(200, 1);
        truncated.length++;
        Response overflow = new Response(200, 1);
        overflow.length--;
        for (Response invalid : new Response[]{new Response(302, 1), new Response(401, 1),
                json, inline, truncated, overflow}) {
            assertThrows(IOException.class,
                () -> TransferPicker.copy(invalid, "login=test", new ByteArrayOutputStream(), () -> true));
        }
    }
}
