import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  let factory = ReactNativeFactory()

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Initialize BridgeKit before JS loads (mirrors Android's MainApplication.onCreate).
    BridgekitDemoInitializer.configure()
    return true
  }
}

/// UIScene lifecycle (iOS 27 refuses to launch apps without it). The scene owns
/// the window; React Native starts in it once the scene connects.
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene,
          let appDelegate = UIApplication.shared.delegate as? AppDelegate else { return }
    let window = UIWindow(windowScene: windowScene)
    self.window = window
    appDelegate.factory.startReactNative(
      withModuleName: "BridgeKitExample",
      in: window,
      launchOptions: nil
    )
  }
}
