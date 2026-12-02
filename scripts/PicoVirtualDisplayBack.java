import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyEvent;
import java.lang.reflect.Method;

public final class PicoVirtualDisplayBack {
    private static final int WAIT_FOR_FINISH = 2;

    public static void main(String[] args) throws Exception {
        int displayId = Integer.parseInt(args[0]);
        if (displayId <= 0) {
            throw new IllegalArgumentException("Expected a virtual display ID");
        }
        Class<?> inputManager = Class.forName("android.hardware.input.InputManager");
        Object manager = inputManager.getMethod("getInstance").invoke(null);
        Method inject = inputManager.getMethod("injectInputEvent", InputEvent.class, int.class);
        Method setDisplayId = InputEvent.class.getMethod("setDisplayId", int.class);

        // Pico's Android 10 policy accepts this device ID; scan code 10001 keeps Back out of its VR forwarding path.
        long time = SystemClock.uptimeMillis();
        KeyEvent down = new KeyEvent(time, time, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK,
                0, 0, 100000, 10001, 0, InputDevice.SOURCE_KEYBOARD);
        for (KeyEvent event : new KeyEvent[] {down, KeyEvent.changeAction(down, KeyEvent.ACTION_UP)}) {
            setDisplayId.invoke(event, displayId);
            if (!Boolean.TRUE.equals(inject.invoke(manager, event, WAIT_FOR_FINISH))) {
                throw new IllegalStateException("Could not send Back to display " + displayId);
            }
        }
    }
}
