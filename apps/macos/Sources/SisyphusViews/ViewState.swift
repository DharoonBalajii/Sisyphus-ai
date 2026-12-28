import SwiftUI

/// SwiftUI's own `State`. The macro of that name in newer SDKs needs a plugin that only the full Xcode has,
/// and this app should also build with the command line tools.
typealias ViewState = SwiftUI.State
