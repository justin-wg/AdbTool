import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;
import org.json.JSONArray;
import org.json.JSONObject;
import java.security.MessageDigest;

public final class ApkSignatures {
    public static void main(String[] args) {
        try {
            PackageManager pm = InstalledAppIcons.systemContext(Integer.parseInt(args[0])).getPackageManager();
            int flags = Build.VERSION.SDK_INT >= 28
                    ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
            PackageInfo old = pm.getPackageInfo(args[1], flags | PackageManager.GET_UNINSTALLED_PACKAGES);
            PackageInfo apk = pm.getPackageArchiveInfo(args[2], flags);
            if (apk == null || !args[1].equals(apk.packageName))
                throw new IllegalArgumentException("设备无法读取待安装 APK 的签名信息");

            int appFlags = old.applicationInfo.flags;
            JSONObject report = new JSONObject();
            report.put("installed", (appFlags & ApplicationInfo.FLAG_INSTALLED) != 0);
            report.put("system", (appFlags & ApplicationInfo.FLAG_SYSTEM) != 0);
            report.put("old", signers(old));
            report.put("incoming", signers(apk));
            System.out.println(report);
        } catch (Exception e) {
            System.err.println(e);
            System.exit(1);
        }
    }

    private static JSONObject signers(PackageInfo info) throws Exception {
        Signature[] current;
        Signature[] history = null;
        if (Build.VERSION.SDK_INT >= 28) {
            SigningInfo signing = info.signingInfo;
            if (signing == null) throw new IllegalArgumentException("设备未返回签名信息");
            current = signing.getApkContentsSigners();
            if (!signing.hasMultipleSigners()) history = signing.getSigningCertificateHistory();
        } else {
            current = info.signatures;
        }
        if (current == null || current.length == 0)
            throw new IllegalArgumentException("签名证书为空");
        return new JSONObject().put("current", fingerprints(current)).put("history", fingerprints(history));
    }

    private static JSONArray fingerprints(Signature[] signatures) throws Exception {
        JSONArray result = new JSONArray();
        if (signatures == null) return result;
        final char[] hex = "0123456789ABCDEF".toCharArray();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Signature signature : signatures) {
            StringBuilder text = new StringBuilder();
            for (byte b : digest.digest(signature.toByteArray())) {
                if (text.length() > 0) text.append(':');
                text.append(hex[(b & 255) >>> 4]).append(hex[b & 15]);
            }
            result.put(text.toString());
        }
        return result;
    }
}
