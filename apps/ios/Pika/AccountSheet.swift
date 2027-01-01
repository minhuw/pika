import SwiftUI

struct AccountSheetView: View {
    let address: String
    let onSignOut: () -> Void

    @State private var isSigningOut = false
    private let theme = PikaTheme.current

    var body: some View {
        VStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Connected to")
                    .font(.footnote)
                    .foregroundStyle(theme.muted)
                Text(address)
                    .font(.body)
                    .foregroundStyle(theme.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 18)
            .padding(.vertical, 12)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(theme.sheetCard)
            )
            .accessibilityElement(children: .combine)

            Button {
                isSigningOut = true
                onSignOut()
            } label: {
                HStack {
                    Text("Sign out")
                        .font(.body)
                        .foregroundStyle(theme.red)
                    Spacer()
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(theme.sheetCard)
                )
                .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(isSigningOut)
            .accessibilityLabel(Text("Sign out"))

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 22)
        .padding(.top, 20)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(theme.sheet)
    }
}
