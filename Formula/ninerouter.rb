class Ninerouter < Formula
  desc "Start and manage the 9Router server"
  homepage "https://www.npmjs.com/package/9router"
  url "https://registry.npmjs.org/9router/-/9router-0.6.3.tgz"
  sha256 "b389511ed6414d1ce230b589b3b07f079cb446923cf826e221e098529aad60ff"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/9router --version").lines.last.strip
  end
end
