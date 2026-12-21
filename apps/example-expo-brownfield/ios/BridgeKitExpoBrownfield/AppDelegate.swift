import BridgeKit
import UIKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
  /// Shared factory — holds the JS engine alive for the process lifetime.
  /// MUST be initialised before any RN root view is requested.
  let rnFactory = ReactNativeFactory()

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    // Initialize BridgeKit BEFORE the JS bundle loads.
    BridgekitDemoInitializer.configure()

    return true
  }
}

/// UIScene lifecycle (iOS 27 refuses to launch apps without it). The native
/// home screen is the entry point, not a React Native view.
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    let window = UIWindow(windowScene: windowScene)
    window.rootViewController = UINavigationController(rootViewController: HomeViewController())
    window.makeKeyAndVisible()
    self.window = window
  }
}
