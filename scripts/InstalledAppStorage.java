import android.app.usage.StorageStats;
import android.app.usage.StorageStatsManager;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Process;
import android.os.UserHandle;
import android.os.storage.StorageManager;
import java.io.IOException;
import java.util.List;
import java.util.UUID;

public final class InstalledAppStorage {
    public static void main(String[] args) {
        if (Build.VERSION.SDK_INT < 26) {
            System.err.println("当前 Android 版本未提供应用空间统计");
            System.exit(1);
        }
        try {
            Context system = InstalledAppIcons.systemContext(Integer.parseInt(args[1]));
            Context caller = Process.myUid() == 2000 ? system.createPackageContext("com.android.shell", 0) : system;
            PackageManager packages = system.getPackageManager();
            StorageStatsManager storage = caller.getSystemService(StorageStatsManager.class);
            if ("--all".equals(args[0])) {
                List<ApplicationInfo> apps = packages.getInstalledApplications(0);
                System.out.println("scanned\t" + apps.size());
                for (ApplicationInfo app : apps) {
                    try {
                        String sizes = sizes(storage, app);
                        String label = InstalledAppIcons.loadLabel(packages, app, null);
                        System.out.println("app\t" + app.packageName + "\t" + label + "\t" + sizes);
                    } catch (PackageManager.NameNotFoundException | IOException | IllegalArgumentException ignored) {
                        // A package may have changed or moved while Android is collecting its storage stats.
                    }
                }
            } else {
                System.out.println("storage\t" + sizes(storage, packages.getApplicationInfo(args[0], 0)));
            }
        } catch (Exception error) {
            System.err.println(error);
            System.exit(1);
        }
    }

    private static String sizes(StorageStatsManager storage, ApplicationInfo app)
            throws IOException, PackageManager.NameNotFoundException {
        UUID volume = app.storageUuid == null ? StorageManager.UUID_DEFAULT : app.storageUuid;
        StorageStats stats = storage.queryStatsForPackage(volume, app.packageName, UserHandle.getUserHandleForUid(app.uid));
        return stats.getAppBytes() + "\t" + stats.getDataBytes() + "\t" + stats.getCacheBytes();
    }
}
