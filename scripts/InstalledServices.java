import android.content.ComponentName;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Process;

public final class InstalledServices {
    public static void main(String[] args) {
        try {
            PackageManager packages = InstalledAppIcons.systemContext(Integer.parseInt(args[0])).getPackageManager();
            int flags = PackageManager.GET_SERVICES | PackageManager.MATCH_DISABLED_COMPONENTS
                    | PackageManager.MATCH_DIRECT_BOOT_AWARE | PackageManager.MATCH_DIRECT_BOOT_UNAWARE;
            System.out.println("installed-services");
            for (PackageInfo app : packages.getInstalledPackages(flags)) {
                if (app.services == null) continue;
                String label = InstalledAppIcons.loadLabel(packages, app.applicationInfo, null);
                for (ServiceInfo service : app.services) {
                    ComponentName component = new ComponentName(service.packageName, service.name);
                    int setting = packages.getComponentEnabledSetting(component);
                    boolean enabled = app.applicationInfo.enabled
                            && (setting == PackageManager.COMPONENT_ENABLED_STATE_DEFAULT
                                ? service.enabled : setting == PackageManager.COMPONENT_ENABLED_STATE_ENABLED);
                    boolean foreground = Build.VERSION.SDK_INT >= 29 && service.getForegroundServiceType() != 0;
                    String restriction = restriction(packages, service, enabled);
                    System.out.println(component.flattenToString() + "\t" + label + "\t" + foreground + "\t" + restriction);
                }
            }
        } catch (Exception error) {
            System.err.println(error);
            System.exit(1);
        }
    }

    private static String restriction(PackageManager packages, ServiceInfo service, boolean enabled) {
        if (!enabled) return "组件或所属应用已停用";
        if (Process.myUid() == 0) return "";
        if (!service.exported) return "组件未对外开放";
        if (service.permission != null && packages.checkPermission(service.permission, "com.android.shell")
                != PackageManager.PERMISSION_GRANTED) return "需要权限 " + service.permission;
        return "";
    }
}
