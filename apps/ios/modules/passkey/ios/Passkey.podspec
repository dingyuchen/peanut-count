Pod::Spec.new do |s|
  s.name = 'Passkey'
  s.version = '0.1.0'
  s.summary = 'Passkey sign-up and sign-in'
  s.description = 'Creates and uses platform passkeys through AuthenticationServices, with WebAuthn JSON in and out.'
  s.license = 'GPL-3.0-only'
  s.author = 'Peanut Count'
  s.homepage = 'https://github.com/dingyuchen/peanut-count'
  s.source = { :path => '.' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
  s.frameworks = 'AuthenticationServices'
end
