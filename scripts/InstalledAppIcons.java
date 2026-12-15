import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.res.Resources;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.os.Looper;
import android.os.UserHandle;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.util.HashMap;
import java.util.Map;

public final class InstalledAppIcons {
    private static final int ICON_SIZE = 64;

    public static void main(String[] args) {
        try {
            readMetadata(systemContext(Integer.parseInt(args[0])), args);
        } catch (Exception error) {
            error.printStackTrace();
            System.exit(1);
        }
    }

    static Context systemContext(int userId) throws ReflectiveOperationException {
        Looper.prepareMainLooper();
        Class<?> activityThread = Class.forName("android.app.ActivityThread");
        Object thread = activityThread.getMethod("systemMain").invoke(null);
        Context context = (Context) activityThread.getMethod("getSystemContext").invoke(thread);
        if (userId == 0) return context;
        UserHandle user = (UserHandle) UserHandle.class.getMethod("of", int.class).invoke(null, userId);
        return (Context) Context.class.getMethod("createContextAsUser", UserHandle.class, int.class)
                .invoke(context, user, 0);
    }

    private static void readMetadata(Context context, String[] args) {
        PackageManager packages = context.getPackageManager();
        Intent launcher = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        Map<String, ResolveInfo> activities = new HashMap<>();
        for (ResolveInfo activity : packages.queryIntentActivities(launcher, 0)) {
            if (activity.activityInfo != null) {
                String name = activity.activityInfo.packageName;
                if (!activities.containsKey(name)) activities.put(name, activity);
            }
        }

        if (args.length > 1) {
            for (int i = 1; i < args.length; i++) {
                String name = args[i];
                try {
                    ApplicationInfo app = packages.getApplicationInfo(name, 0);
                    System.out.println(name + "\t\t" + loadIcon(packages, app, activities.get(name)));
                } catch (PackageManager.NameNotFoundException ignored) {
                    // The app may have been uninstalled during this batch.
                }
            }
            return;
        }
        for (PackageInfo info : packages.getInstalledPackages(0)) {
            ApplicationInfo app = info.applicationInfo;
            ResolveInfo activity = activities.get(info.packageName);
            String label = app == null ? "" : loadLabel(packages, app, activity);
            long versionCode = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : (info.versionCode & 0xffffffffL);
            int minSdk = app != null && Build.VERSION.SDK_INT >= 24 ? app.minSdkVersion : 0;
            int targetSdk = app == null ? 0 : app.targetSdkVersion;
            System.out.println(info.packageName + "\t" + label + "\t\t" + field(info.versionName)
                    + "\t" + versionCode + "\t" + info.firstInstallTime + "\t" + info.lastUpdateTime
                    + "\t" + minSdk + "\t" + targetSdk);
        }
    }

    private static String field(CharSequence value) {
        return value == null ? "" : value.toString().replace('\t', ' ').replace('\n', ' ').replace('\r', ' ').trim();
    }

    static String loadLabel(PackageManager packages, ApplicationInfo app, ResolveInfo activity) {
        try {
            CharSequence label = activity == null ? null : activity.loadLabel(packages);
            if (label == null || label.toString().trim().isEmpty() || app.packageName.contentEquals(label)) {
                label = app.loadLabel(packages);
            }
            return field(label);
        } catch (RuntimeException ignored) {
            return "";
        }
    }

    private static String loadIcon(PackageManager packages, ApplicationInfo app, ResolveInfo activity) {
        try {
            int iconId = activity != null && activity.getIconResource() != 0 ? activity.getIconResource() : app.icon;
            if (iconId == 0) return "";
            // ColorOS can crash in its launcher icon theming code when called from an ADB process.
            Resources resources = packages.getResourcesForApplication(app);
            Drawable icon;
            try {
                icon = resources.getDrawable(iconId, null);
            } catch (Resources.NotFoundException missingLauncherIcon) {
                if (app.icon == 0 || app.icon == iconId) return "";
                icon = resources.getDrawable(app.icon, null);
            }
            return icon != null ? render(icon) : "";
        } catch (PackageManager.NameNotFoundException | RuntimeException ignored) {
            return "";
        }
    }

    private static String render(Drawable icon) {
        Bitmap bitmap = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        try {
            int width = Math.max(1, icon.getIntrinsicWidth());
            int height = Math.max(1, icon.getIntrinsicHeight());
            double scale = (double) ICON_SIZE / Math.max(width, height);
            int w = Math.max(1, (int) Math.round(width * scale));
            int h = Math.max(1, (int) Math.round(height * scale));
            int x = (ICON_SIZE - w) / 2;
            int y = (ICON_SIZE - h) / 2;
            icon.setBounds(x, y, x + w, y + h);
            icon.draw(new Canvas(bitmap));
            ByteArrayOutputStream png = new ByteArrayOutputStream();
            return bitmap.compress(Bitmap.CompressFormat.PNG, 100, png)
                    ? Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP) : "";
        } finally {
            bitmap.recycle();
        }
    }
}
