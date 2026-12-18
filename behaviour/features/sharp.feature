Feature: A still page at the screen's full sharpness
  On a Retina screen, a page that has stopped moving is shown with every pixel the screen has, like a page in any browser.

  @retina
  Scenario: A page that stops moving is shown at the screen's own pixels
    Given Browser shows the long page
    When the wheel turns down 30 steps of 40 pixels, 60 a second
    Then Browser's view shows the page at the screen's own pixels

  Scenario: On an ordinary screen the page is shown as Chrome casts it
    Given Browser shows the long page
    When the wheel turns down 30 steps of 40 pixels, 60 a second
    Then Browser's view shows the page at the screen's own pixels
