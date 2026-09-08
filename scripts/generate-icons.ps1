# Regenerates public/icons/*.png (the PWA/home-screen mic icon) from scratch.
# Run this again if the design or --accent color (public/styles.css) ever
# changes; the PNGs are committed as static assets, not generated at boot.
#
# Uses .NET's System.Drawing (GDI+) directly rather than an SVG rasterizer —
# the ffmpeg build on this machine has no working SVG decoder ("Decoding
# requested, but no decoder found for: svg", confirmed by actually trying
# it), and this avoids adding any new npm dependency for a one-off static
# asset. public/icons/icon.svg is kept alongside as the hand-authored
# reference this script's coordinates were transcribed from — keep both in
# sync if you edit the design.

Add-Type -AssemblyName System.Drawing

function New-MicIconBitmap([int]$size) {
  $scale = [float]($size / 512.0)
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::FromArgb(255, 0x7c, 0x5c, 0xff)) # --accent

  $white = [System.Drawing.Color]::White
  $cx = [float](256 * $scale)

  # Every shape below is a thick round-capped line/arc — GDI+ round line
  # caps produce an exact capsule/pill shape, which is all this glyph needs
  # (mic head, stem, base bar) plus one arc for the "U" cradle.

  $headPen = New-Object System.Drawing.Pen -ArgumentList $white, ([float](80 * $scale))
  $headPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $headPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($headPen, $cx, [float](136 * $scale), $cx, [float](216 * $scale))

  # GDI+ arc angles start at 3 o'clock and sweep clockwise, so 0->180 sweeps
  # right-middle -> bottom -> left-middle: exactly the U-shaped cradle.
  $arcPen = New-Object System.Drawing.Pen -ArgumentList $white, ([float](28 * $scale))
  $arcPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $arcPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $r = [float](80 * $scale)
  $boundingBox = New-Object System.Drawing.RectangleF(([float](256 * $scale) - $r), ([float](256 * $scale) - $r), (2 * $r), (2 * $r))
  $g.DrawArc($arcPen, $boundingBox, [float]0, [float]180)

  $stemPen = New-Object System.Drawing.Pen -ArgumentList $white, ([float](26 * $scale))
  $stemPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $stemPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($stemPen, $cx, [float](336 * $scale), $cx, [float](392 * $scale))

  $basePen = New-Object System.Drawing.Pen -ArgumentList $white, ([float](26 * $scale))
  $basePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $basePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($basePen, [float](192 * $scale), [float](392 * $scale), [float](320 * $scale), [float](392 * $scale))

  $g.Dispose()
  return $bmp
}

function New-MicIcon([int]$size, [string]$outPath) {
  $bmp = New-MicIconBitmap $size
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

$dir = Join-Path $PSScriptRoot '..\public\icons'
New-MicIcon -size 512 -outPath (Join-Path $dir 'icon-512.png')
New-MicIcon -size 192 -outPath (Join-Path $dir 'icon-192.png')
New-MicIcon -size 180 -outPath (Join-Path $dir 'apple-touch-icon.png')
New-MicIcon -size 32  -outPath (Join-Path $dir 'favicon-32.png')
Write-Host "Regenerated icons in $dir"
