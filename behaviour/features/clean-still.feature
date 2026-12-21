Feature: A still page is shown clean
  While a page moves, Browser shows it lighter so it keeps up; once it has stopped, its picture is taken again clean, so fine detail is as the page draws it.

  @UC-BROWSER-25
  Scenario: A page that has stopped moving is shown with its fine detail
    Given Browser shows the noise page
    Then the noise is drawn within 4 grey levels of the page's own, within 3 seconds

  @retina
  @UC-BROWSER-26
  Scenario: On a Retina screen, a scrolled page that stops is shown where it was scrolled to
    Given Browser shows the noise page
    When the wheel turns down 4 steps of 30 pixels, 10 a second
    Then the noise where the page says it is scrolled to is drawn within 4 grey levels of the page's own, within 3 seconds
