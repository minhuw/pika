import SwiftUI

struct SignInView: View {
    @Environment(AppModel.self) private var app
    @Bindable var model: SignInModel
    @FocusState private var addressFocused: Bool
    private let theme = PikaTheme.current

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    Spacer(minLength: 24)
                        .frame(maxHeight: 120)
                    logo
                    Text("Pika")
                        .font(.title2.bold())
                        .foregroundStyle(theme.ink)
                        .padding(.top, 12)
                    if let message = model.message {
                        Text(message)
                            .font(.footnote)
                            .foregroundStyle(model.messageIsError ? theme.red : theme.muted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                            .padding(.top, 14)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Server address")
                            .font(.subheadline)
                            .foregroundStyle(theme.muted)
                            .padding(.leading, 4)
                        TextField(
                            "",
                            text: $model.addressText,
                            prompt: Text("https://pika.example.com").foregroundStyle(theme.faint)
                        )
                        .font(.body)
                        .foregroundStyle(theme.ink)
                        .textFieldStyle(.plain)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .submitLabel(.go)
                        .focused($addressFocused)
                        .allowsHitTesting(!model.isSigningIn)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 50)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(theme.raised)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(theme.fieldBorder, lineWidth: 1)
                        )
                        .onSubmit { Task { await app.signIn() } }
                        .accessibilityLabel(Text("Server address"))
                    }
                    .padding(.horizontal, 28)
                    .padding(.top, model.message == nil ? 46 : 20)

                    Button {
                        addressFocused = false
                        Task { await app.signIn() }
                    } label: {
                        HStack(spacing: 8) {
                            if model.isSigningIn {
                                ProgressView()
                                    .tint(theme.onAccent)
                                Text("Signing in…")
                            } else {
                                Text("Sign in")
                            }
                        }
                        .font(.body.weight(.semibold))
                        .foregroundStyle(theme.onAccent)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(Capsule().fill(theme.accent))
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .allowsHitTesting(!model.isSigningIn)
                    .padding(.horizontal, 28)
                    .padding(.top, 16)
                    .accessibilityLabel(Text(model.isSigningIn ? "Signing in…" : "Sign in"))

                    Spacer(minLength: 24)
                }
                .frame(minHeight: proxy.size.height)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(theme.paper.ignoresSafeArea())
        }
    }

    private var logo: some View {
        Image("PikaLogo")
            .resizable()
            .scaledToFit()
            .frame(width: 58, height: 58)
            .frame(width: 92, height: 92)
            .background(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(theme.logoFill)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .stroke(theme.logoBorder, lineWidth: 1)
            )
            .accessibilityHidden(true)
    }
}
