# Draws the Crosstalk icon (two overlapping chat bubbles) and writes
# app\icon-256.png and app\crosstalk.ico (16-256 px, PNG-compressed entries).
Add-Type -AssemblyName System.Drawing
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function New-RoundRect([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function New-Bubble([single]$x, [single]$y, [single]$w, [single]$h, [bool]$tailLeft) {
  $p = New-RoundRect $x $y $w $h ($h * 0.32)
  $t = New-Object System.Drawing.Drawing2D.GraphicsPath
  if ($tailLeft) {
    $t.AddPolygon([System.Drawing.PointF[]]@(
      (New-Object System.Drawing.PointF(($x + $w * 0.2), ($y + $h * 0.85))),
      (New-Object System.Drawing.PointF(($x + $w * 0.12), ($y + $h * 1.24))),
      (New-Object System.Drawing.PointF(($x + $w * 0.42), ($y + $h * 0.97)))))
  } else {
    $t.AddPolygon([System.Drawing.PointF[]]@(
      (New-Object System.Drawing.PointF(($x + $w * 0.8), ($y + $h * 0.85))),
      (New-Object System.Drawing.PointF(($x + $w * 0.88), ($y + $h * 1.24))),
      (New-Object System.Drawing.PointF(($x + $w * 0.58), ($y + $h * 0.97)))))
  }
  $p.AddPath($t, $false)
  $p.FillMode = [System.Drawing.Drawing2D.FillMode]::Winding
  return $p
}

function Render([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $s = $size / 256.0
  $g.ScaleTransform($s, $s)

  # background tile
  $bg = New-RoundRect 8 8 240 240 56
  $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Point(0, 0)), (New-Object System.Drawing.Point(256, 256)),
    [System.Drawing.Color]::FromArgb(255, 30, 35, 48), [System.Drawing.Color]::FromArgb(255, 15, 17, 21))
  $g.FillPath($grad, $bg)
  $g.DrawPath((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 52, 60, 80), 4)), $bg)

  # back bubble (green), front bubble (accent blue) with dark outline to separate them
  $back = New-Bubble 104 44 116 84 $false
  $g.FillPath((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 74, 222, 128))), $back)
  $front = New-Bubble 38 98 140 100 $true
  $g.DrawPath((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 18, 21, 28), 14)), $front)
  $g.FillPath((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 124, 156, 255))), $front)

  # three dots on the front bubble
  $dot = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 17, 21))
  foreach ($cx in 74, 108, 142) { $g.FillEllipse($dot, $cx - 10, 138, 20, 20) }

  $g.Dispose()
  return $bmp
}

$sizes = 16, 24, 32, 48, 64, 128, 256
$pngs = @()
foreach ($sz in $sizes) {
  $bmp = Render $sz
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  if ($sz -eq 256) { $bmp.Save((Join-Path $here 'icon-256.png'), [System.Drawing.Imaging.ImageFormat]::Png) }
  $bmp.Dispose()
  $pngs += , $ms.ToArray()
}

# ICO container: header, directory entries, then the PNG blobs
$out = New-Object System.IO.MemoryStream
$w = New-Object System.IO.BinaryWriter($out)
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $sz = $sizes[$i]; $len = $pngs[$i].Length
  $b = if ($sz -ge 256) { 0 } else { $sz }
  $w.Write([byte]$b); $w.Write([byte]$b); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$len); $w.Write([uint32]$offset)
  $offset += $len
}
foreach ($p in $pngs) { $w.Write($p) }
$w.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $here 'crosstalk.ico'), $out.ToArray())
Write-Host "Wrote crosstalk.ico and icon-256.png"
