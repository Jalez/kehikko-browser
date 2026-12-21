Feature: The wheel and the pointer on the page Browser shows
  The page scrolls as far as the wheel turns, at a trackpad's pace, and a click lands on what is under the pointer.

  @UC-BROWSER-41
  Scenario: The page scrolls as far as the wheel turns, sixty steps a second
    Given Browser shows the long page
    When the wheel turns down 120 steps of 40 pixels, 60 a second
    Then the page is scrolled down 4800 pixels

  @UC-BROWSER-42
  Scenario: A click lands on what is under the pointer
    Given Browser shows the target page
    When I click the middle of the target on Browser's view
    Then the page hears the click on its target, where I clicked
